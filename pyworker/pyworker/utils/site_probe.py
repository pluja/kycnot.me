"""
Asks a website for its home page the way a visitor's browser would, and reads the answer: is the site up, what stands
in front of it, and did we only reach a bot wall.
"""

import enum
import re
import socket
import threading
import uuid
from dataclasses import dataclass, replace
from typing import Callable, Dict, List, Optional
from urllib.parse import urljoin, urlsplit

import requests
import urllib3

from pyworker.config import config
from pyworker.utils.public_http import is_public_address, pinned_get

MAX_REDIRECTS = 5
# A whole check, redirects included, gets this long; a server that drips its headers then says nothing either way.
CHECK_DEADLINE_SECONDS = 60
# Enough of the page to recognise a challenge; the rest is never read.
BODY_BYTES = 16384
# Reaching an onion address means building a circuit to it first, which alone can take half a minute.
TOR_TIMEOUT_SECONDS = (45, 30)
TOR_DEADLINE_SECONDS = 90
# Only these resolver errors mean the name is gone; anything else is our resolver failing.
_NAME_GONE_ERRORS = {
    socket.EAI_NONAME,
    getattr(socket, "EAI_NODATA", socket.EAI_NONAME),
}
# EAI_AGAIN is also what a domain whose own name servers stopped answering gives (common once a domain is abandoned).
# It only counts against the site when this name still resolves, which shows our resolver is fine.
RESOLVER_PROBE_HOST = "example.com"
TOR_CANARY_URLS = ("https://check.torproject.org/", "https://www.torproject.org/")

# Sites treat an unusual client differently, so both identities copy the browser most visitors on that path use:
# Chrome on Windows directly, Tor Browser (Firefox ESR) through Tor. Encodings we cannot decode are left out.
_CHROME = config.MONITOR_CHROME_MAJOR
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    f"Chrome/{_CHROME}.0.0.0 Safari/537.36"
)
BROWSER_HEADERS: Dict[str, str] = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,"
    "application/signed-exchange;v=b3;q=0.7",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate",
    "Sec-Ch-Ua": f'"Chromium";v="{_CHROME}", "Google Chrome";v="{_CHROME}", "Not?A_Brand";v="99"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"Windows"',
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
}
_FIREFOX = config.MONITOR_TOR_FIREFOX_MAJOR
TOR_BROWSER_HEADERS: Dict[str, str] = {
    "User-Agent": f"Mozilla/5.0 (Windows NT 10.0; rv:{_FIREFOX}.0) Gecko/20100101 Firefox/{_FIREFOX}.0",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
    "Accept-Encoding": "gzip, deflate",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
}

# Challenges answer with one of these. Any other error status is an error, whatever its page says.
_WALL_STATUSES = (403, 429, 503)
# Ordinary pages carry some of these too (a login form with a captcha), so they only count on a wall status.
_WALL_MARKERS = (
    "just a moment...",
    "_cf_chl_opt",
    "ddos-guard",
    "checking your browser",
    "captcha",
    "verify you are human",
    "are you a robot",
    "enable javascript",
    "javascript is required",
    "ddos protection",
    "security check",
)
# Anubis shows its challenge with status 200, so its own markers count on a page that otherwise looks fine.
_ANUBIS_MARKERS = (
    "within.website/x/cmd/anubis",
    "making sure you're not a bot",
    "making sure you&#39;re not a bot",
)
_BLOCKED_STATUSES = (403, 429, 451)
_ONION_HOST = re.compile(r"^([a-z0-9-]+\.)*[a-z2-7]{56}\.onion$")

_CONNECTION_FAILURES = (
    urllib3.exceptions.NewConnectionError,
    urllib3.exceptions.ConnectTimeoutError,
    urllib3.exceptions.ReadTimeoutError,
    urllib3.exceptions.ProtocolError,
)


class Outcome(enum.Enum):
    UP = "UP"
    DOWN = "DOWN"
    # The check says nothing either way: our resolver failed, the address is not public, the answer never ended.
    UNKNOWN = "UNKNOWN"


class TorAccess(enum.Enum):
    OPEN = "OPEN"
    CHALLENGE = "CHALLENGE"
    BLOCKED = "BLOCKED"


@dataclass(frozen=True)
class Probe:
    outcome: Outcome
    status: Optional[int] = None
    front: Optional[str] = None
    # The answer was a challenge page: the site is up, and nothing behind the wall was seen.
    bot_wall: bool = False
    onion_location: Optional[str] = None


UNKNOWN = Probe(Outcome.UNKNOWN)
DOWN = Probe(Outcome.DOWN)


def _front(headers: Dict[str, str]) -> Optional[str]:
    server = headers.get("server", "")
    if "cf-ray" in headers or "cloudflare" in server:
        return "CLOUDFLARE"
    if "ddos-guard" in server:
        return "DDOS_GUARD"
    return None


def _is_bot_wall(status: int, headers: Dict[str, str], body: bytes) -> bool:
    if headers.get("cf-mitigated") == "challenge":
        return True
    text = body.decode("utf-8", "replace").lower()
    if status in _WALL_STATUSES:
        return any(marker in text for marker in _WALL_MARKERS + _ANUBIS_MARKERS)
    return status < 400 and any(marker in text for marker in _ANUBIS_MARKERS)


def _onion_host(headers: Dict[str, str]) -> Optional[str]:
    try:
        host = urlsplit(headers.get("onion-location", "")).hostname or ""
    except ValueError:
        return None
    return host if _ONION_HOST.match(host) else None


def read_response(status: int, headers: Dict[str, str], body: bytes) -> Probe:
    """What a final (non-redirect) answer says about the site. Header names must be lowercase."""
    headers = {name: value.lower() for name, value in headers.items()}
    front = _front(headers)
    onion_location = _onion_host(headers)
    if _is_bot_wall(status, headers, body):
        return Probe(Outcome.UP, status, front, True, onion_location)
    is_down = status in (404, 410) or status >= 500
    return Probe(
        Outcome.DOWN if is_down else Outcome.UP, status, front, False, onion_location
    )


def _lowercase(headers) -> Dict[str, str]:
    return {name.lower(): value for name, value in headers.items()}


def _resolver_works() -> bool:
    try:
        return bool(
            socket.getaddrinfo(RESOLVER_PROBE_HOST, None, type=socket.SOCK_STREAM)
        )
    except socket.gaierror:
        return False


def _probe(url: str) -> Probe:
    for _ in range(MAX_REDIRECTS + 1):
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return UNKNOWN
        try:
            addresses = [
                str(info[4][0]).split("%")[0]
                for info in socket.getaddrinfo(
                    parts.hostname, None, type=socket.SOCK_STREAM
                )
            ]
        except socket.gaierror as error:
            if error.errno in _NAME_GONE_ERRORS:
                return DOWN
            name_servers_dead = error.errno == socket.EAI_AGAIN and _resolver_works()
            return DOWN if name_servers_dead else UNKNOWN
        if not addresses or not all(is_public_address(a) for a in addresses):
            return UNKNOWN
        try:
            status, headers, body = pinned_get(
                parts,
                addresses[0],
                user_agent=BROWSER_USER_AGENT,
                headers=BROWSER_HEADERS,
                timeout=urllib3.Timeout(connect=10, read=20),
                max_body_bytes=BODY_BYTES,
            )
        except _CONNECTION_FAILURES:
            return DOWN
        # Certificate errors included: a browser repairs chains this client cannot, so they prove nothing.
        except urllib3.exceptions.HTTPError:
            return UNKNOWN
        location = headers.get("Location")
        if 300 <= status < 400 and location:
            url = urljoin(url, location)
            continue
        probe = read_response(status, _lowercase(headers), body)
        # Browsers only honour an announced onion address over https, where nobody on the path can inject one.
        return probe if parts.scheme == "https" else replace(probe, onion_location=None)
    return UNKNOWN


def _within_deadline(
    check: Callable[[], Probe], seconds: Optional[float] = None
) -> Probe:
    outcome: List[Probe] = [UNKNOWN]

    def run() -> None:
        try:
            outcome[0] = check()
        except (ValueError, UnicodeError):
            outcome[0] = UNKNOWN

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(CHECK_DEADLINE_SECONDS if seconds is None else seconds)
    return UNKNOWN if thread.is_alive() else outcome[0]


def probe_site(url: str) -> Probe:
    """One direct visit to a clearnet address.

    The addresses come from users, so redirects are followed by hand, no request goes to a private address, and a
    check that runs past its deadline or trips over a malformed address says nothing rather than stopping the run.
    """
    return _within_deadline(lambda: _probe(url))


def tor_is_configured() -> bool:
    return bool(config.TOR_PROXY)


def _tor_proxies(new_circuit: bool) -> Dict[str, str]:
    # Tor gives each username its own circuits. A new one costs time, so only visits that need a different exit
    # ask for it.
    username = uuid.uuid4().hex if new_circuit else "monitor"
    proxy = f"socks5h://{username}:x@{config.TOR_PROXY}"
    return {"http": proxy, "https": proxy}


def _probe_through_tor(url: str, new_circuit: bool) -> Probe:
    proxies = _tor_proxies(new_circuit)
    with requests.Session() as session:
        session.trust_env = False
        # Redirects are followed by hand: requests would read every redirect body whole, however large.
        for _ in range(MAX_REDIRECTS + 1):
            parts = urlsplit(url)
            if parts.scheme not in ("http", "https") or not parts.hostname:
                return UNKNOWN
            try:
                response = session.get(
                    url,
                    headers=TOR_BROWSER_HEADERS,
                    proxies=proxies,
                    timeout=TOR_TIMEOUT_SECONDS,
                    stream=True,
                    allow_redirects=False,
                    # An onion address authenticates the site itself, and most onion certificates are
                    # self-signed.
                    verify=not parts.hostname.endswith(".onion"),
                )
            except requests.exceptions.SSLError:
                return UNKNOWN
            except requests.RequestException:
                return DOWN
            with response:
                location = response.headers.get("Location")
                if 300 <= response.status_code < 400 and location:
                    url = urljoin(url, location)
                    continue
                try:
                    body = next(response.iter_content(BODY_BYTES), b"")
                except requests.RequestException:
                    return DOWN
                probe = read_response(
                    response.status_code, _lowercase(response.headers), body
                )
                # An exit node can add headers to an answer, so an onion address announced here is not trusted.
                return replace(probe, onion_location=None)
    return UNKNOWN


def probe_through_tor(url: str, tries: int = 1, new_circuit: bool = False) -> Probe:
    """A visit through Tor, to an onion address or a clearnet one. Tor circuits fail often, so a visit that does not
    find the site up is tried again, and the last answer stands."""
    probe = UNKNOWN
    for _ in range(tries):
        probe = _within_deadline(
            lambda: _probe_through_tor(url, new_circuit), TOR_DEADLINE_SECONDS
        )
        if probe.outcome == Outcome.UP:
            break
    return probe


def tor_is_ready() -> bool:
    """Whether Tor itself reaches the internet, so a failed visit can be blamed on the site."""
    return tor_is_configured() and any(
        probe_through_tor(url).outcome == Outcome.UP for url in TOR_CANARY_URLS
    )


def tor_access(url: str, tries: int = 3) -> Optional[TorAccess]:
    """How a clearnet site treats visitors who arrive through Tor: the best answer of a few exits, because one bad
    exit says little. None when no visit said anything."""
    seen: List[TorAccess] = []
    for _ in range(tries):
        probe = probe_through_tor(url, new_circuit=True)
        if probe.outcome == Outcome.UNKNOWN:
            continue
        if probe.bot_wall:
            seen.append(TorAccess.CHALLENGE)
        elif probe.outcome == Outcome.DOWN or probe.status in _BLOCKED_STATUSES:
            seen.append(TorAccess.BLOCKED)
        else:
            return TorAccess.OPEN
    if TorAccess.CHALLENGE in seen:
        return TorAccess.CHALLENGE
    return TorAccess.BLOCKED if seen else None
