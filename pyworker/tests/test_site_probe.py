import http.server
import socket
import threading
import time
from unittest.mock import MagicMock, patch
from urllib.parse import urlsplit

import requests
import urllib3

from pyworker.utils import site_probe
from pyworker.utils.public_http import pinned_get
from pyworker.utils.site_probe import Outcome, Probe, TorAccess


def _resolves_to(address):
    return patch.object(
        site_probe.socket,
        "getaddrinfo",
        return_value=[(None, None, None, "", (address, 0))],
    )


def _answers(status, headers=None, body=b""):
    return patch.object(
        site_probe, "pinned_get", return_value=(status, headers or {}, body)
    )


def test_a_site_is_down_when_it_fails_to_answer_or_answers_with_an_error():
    with _resolves_to("93.184.216.34"):
        for failure in (
            urllib3.exceptions.NewConnectionError(None, "refused"),
            urllib3.exceptions.ReadTimeoutError(None, None, "slow"),
        ):
            with patch.object(site_probe, "pinned_get", side_effect=failure):
                probe = site_probe.probe_site("https://gone.test")
                assert probe.outcome is Outcome.DOWN
        for status, outcome in (
            (200, Outcome.UP),
            (403, Outcome.UP),
            (429, Outcome.UP),
            (404, Outcome.DOWN),
            (410, Outcome.DOWN),
            (503, Outcome.DOWN),
        ):
            with _answers(status):
                assert site_probe.probe_site("https://site.test").outcome is outcome


def test_a_challenge_page_means_the_site_is_up_behind_a_wall():
    for status, headers, body in (
        (503, {"cf-ray": "8f1-AMS", "cf-mitigated": "challenge"}, b""),
        (503, {"server": "cloudflare"}, b"<title>Just a moment...</title>"),
        (403, {"server": "ddos-guard"}, b"<html>DDoS-Guard</html>"),
        (200, {}, b"<p>Making sure you're not a bot!</p>"),
        (403, {}, b"Please solve the CAPTCHA to continue"),
        (503, {}, b"<title>site.test | Checking Your Browser</title>"),
        (503, {}, b"<noscript>Please enable JavaScript to continue</noscript>"),
    ):
        probe = site_probe.read_response(status, headers, body)
        assert (probe.outcome, probe.bot_wall) == (Outcome.UP, True), (status, headers)
    escaped_anubis = b"<p>Making sure you&#39;re not a bot!</p>"
    assert site_probe.read_response(200, {}, escaped_anubis).bot_wall


def test_an_ordinary_or_broken_page_is_not_a_wall():
    cloudflare = {"cf-ray": "8f1-AMS", "server": "cloudflare"}
    detection_script = b'<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js">'
    for status, headers, body, outcome in (
        (200, {}, b"<form>captcha</form>", Outcome.UP),
        (200, cloudflare, detection_script, Outcome.UP),
        (503, {}, b"maintenance", Outcome.DOWN),
        (
            502,
            {"server": "ddos-guard"},
            b"<html>DDoS-Guard: bad gateway</html>",
            Outcome.DOWN,
        ),
        (500, {}, b"Please enable JavaScript", Outcome.DOWN),
    ):
        probe = site_probe.read_response(status, headers, body)
        assert (probe.outcome, probe.bot_wall) == (outcome, False), (status, body)


def test_cloudflare_says_when_the_site_behind_it_is_down():
    cloudflare = {"cf-ray": "8f1-AMS", "server": "cloudflare"}
    for status in (520, 521, 522, 523, 526, 530):
        probe = site_probe.read_response(status, cloudflare, b"")
        assert (probe.outcome, probe.front) == (Outcome.DOWN, "CLOUDFLARE"), status
    assert site_probe.read_response(200, cloudflare, b"").front == "CLOUDFLARE"
    ddos_guard = site_probe.read_response(200, {"server": "DDoS-Guard"}, b"")
    assert ddos_guard.front == "DDOS_GUARD"
    assert site_probe.read_response(200, {"server": "nginx"}, b"").front is None


ONION = "o54hon2e2vj6c7m3aqqu6uyece65by3vgoxxhlqlsvkmacw6a7m7kiad.onion"


def test_only_a_real_onion_address_is_read_from_the_header():
    announced = {"onion-location": f"http://{ONION.upper()}/path"}
    assert site_probe.read_response(200, announced, b"").onion_location == ONION
    for value in (
        "https://example.com/",
        "http://short.onion/",
        "http://<img src=x>.onion/",
        "http://[x",
    ):
        probe = site_probe.read_response(200, {"onion-location": value}, b"")
        assert probe.onion_location is None, value


def test_an_onion_address_announced_over_plain_http_is_ignored():
    announced = {"onion-location": f"http://{ONION}/"}
    with _resolves_to("93.184.216.34"), _answers(200, announced):
        assert site_probe.probe_site("https://site.test").onion_location == ONION
        assert site_probe.probe_site("http://site.test").onion_location is None


def test_a_certificate_error_says_nothing():
    failure = urllib3.exceptions.SSLError("unable to get local issuer certificate")
    with (
        _resolves_to("93.184.216.34"),
        patch.object(site_probe, "pinned_get", side_effect=failure),
    ):
        assert site_probe.probe_site("https://site.test").outcome is Outcome.UNKNOWN


def test_only_a_name_that_no_longer_exists_is_down():
    gone = socket.gaierror(socket.EAI_NONAME, "unknown name")
    with patch.object(site_probe.socket, "getaddrinfo", side_effect=gone):
        assert site_probe.probe_site("https://expired.test").outcome is Outcome.DOWN
    resolver_down = socket.gaierror(socket.EAI_AGAIN, "temporary failure")
    with patch.object(site_probe.socket, "getaddrinfo", side_effect=resolver_down):
        assert site_probe.probe_site("https://fine.test").outcome is Outcome.UNKNOWN


def test_a_name_whose_own_servers_fail_is_down_when_our_resolver_works():
    def resolve(host, *_args, **_kwargs):
        if host == site_probe.RESOLVER_PROBE_HOST:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.215.14", 0))]
        raise socket.gaierror(socket.EAI_AGAIN, "temporary failure")

    with patch.object(site_probe.socket, "getaddrinfo", side_effect=resolve):
        probe = site_probe.probe_site("https://abandoned.test")
        assert probe.outcome is Outcome.DOWN


def test_private_addresses_are_never_requested():
    for address in (
        "127.0.0.1",
        "10.0.0.5",
        "169.254.169.254",
        "100.64.0.1",
        "::1",
        "64:ff9b::7f00:1",
    ):
        with _resolves_to(address), patch.object(site_probe, "pinned_get") as fetch:
            probe = site_probe.probe_site("http://internal.test")
            assert probe.outcome is Outcome.UNKNOWN, address
            fetch.assert_not_called()


def test_redirects_are_checked_hop_by_hop():
    addresses = iter(["93.184.216.34", "10.0.0.5"])
    with (
        patch.object(
            site_probe.socket,
            "getaddrinfo",
            side_effect=lambda *args, **kwargs: [
                (None, None, None, "", (next(addresses), 0))
            ],
        ),
        _answers(301, {"Location": "http://internal.test/admin"}) as fetch,
    ):
        assert site_probe.probe_site("https://public.test").outcome is Outcome.UNKNOWN
    assert fetch.call_count == 1
    with _resolves_to("93.184.216.34"), _answers(302, {"Location": "/again"}):
        assert site_probe.probe_site("https://loop.test").outcome is Outcome.UNKNOWN


def test_a_malformed_redirect_says_nothing_instead_of_failing_the_run():
    with _resolves_to("93.184.216.34"), _answers(302, {"Location": "http://["}):
        assert site_probe.probe_site("https://odd.test").outcome is Outcome.UNKNOWN


def test_a_check_past_its_deadline_says_nothing():
    with (
        _resolves_to("93.184.216.34"),
        patch.object(site_probe, "CHECK_DEADLINE_SECONDS", 0.1),
        patch.object(
            site_probe,
            "pinned_get",
            side_effect=lambda *args, **kwargs: time.sleep(1) or (200, {}, b""),
        ),
    ):
        assert site_probe.probe_site("https://drip.test").outcome is Outcome.UNKNOWN


def test_the_request_goes_to_the_checked_address_looking_like_a_browser():
    seen = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen["host"], seen["path"] = self.headers["Host"], self.path
            seen["agent"] = self.headers["User-Agent"]
            seen["fetch_mode"] = self.headers["Sec-Fetch-Mode"]
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.handle_request, daemon=True).start()
    port = server.server_address[1]
    status, _, _ = pinned_get(
        urlsplit(f"http://site.test:{port}/a?b=1"),
        "127.0.0.1",
        user_agent=site_probe.BROWSER_USER_AGENT,
        headers=site_probe.BROWSER_HEADERS,
        timeout=urllib3.Timeout(connect=5, read=5),
    )
    server.server_close()
    assert status == 204
    assert seen == {
        "host": f"site.test:{port}",
        "path": "/a?b=1",
        "agent": site_probe.BROWSER_USER_AGENT,
        "fetch_mode": "navigate",
    }


def _tor_answers(*responses):
    session = MagicMock()
    session.__enter__.return_value = session
    answers = []
    for response in responses:
        if isinstance(response, Exception):
            answers.append(response)
            continue
        status, headers, body = response
        answer = MagicMock(status_code=status, headers=headers)
        answer.__enter__.return_value = answer
        answer.iter_content.return_value = iter([body])
        answers.append(answer)
    session.get.side_effect = answers
    session.answers = answers
    return patch.object(site_probe.requests, "Session", return_value=session), session


def test_tor_redirects_are_followed_by_hand_without_reading_their_bodies():
    patched, session = _tor_answers(
        (302, {"Location": "https://site.test/home"}, b"x" * 10),
        (200, {"onion-location": f"http://{ONION}/"}, b"home"),
    )
    with patched:
        probe = site_probe.probe_through_tor("http://abc.onion")
    onion_hop, clearnet_hop = session.get.call_args_list
    assert clearnet_hop.args == ("https://site.test/home",)
    assert onion_hop.kwargs["allow_redirects"] is False
    # Certificates are only waived for the onion hop, and an exit node's headers are not trusted.
    assert (onion_hop.kwargs["verify"], clearnet_hop.kwargs["verify"]) == (False, True)
    session.answers[0].iter_content.assert_not_called()
    assert (probe.outcome, probe.onion_location) == (Outcome.UP, None)


def test_a_tor_redirect_loop_or_certificate_error_says_nothing():
    hops = [(302, {"Location": "/again"}, b"")] * (site_probe.MAX_REDIRECTS + 1)
    patched, _ = _tor_answers(*hops)
    with patched:
        probe = site_probe.probe_through_tor("https://loop.test")
    assert probe.outcome is Outcome.UNKNOWN
    patched, _ = _tor_answers(requests.exceptions.SSLError("bad certificate"))
    with patched:
        probe = site_probe.probe_through_tor("https://site.test")
    assert probe.outcome is Outcome.UNKNOWN


def test_a_visit_through_tor_looks_like_tor_browser_and_gets_a_new_exit_on_request():
    patched, session = _tor_answers(*[(200, {}, b"ok")] * 3)
    with patched, patch.object(site_probe.config, "TOR_PROXY", "tor-proxy:9050"):
        assert site_probe.probe_through_tor("http://abc.onion").outcome is Outcome.UP
        for _ in range(2):
            site_probe.probe_through_tor("https://site.test", new_circuit=True)
    onion_call, clearnet_call, second_exit_call = session.get.call_args_list
    assert onion_call.kwargs["headers"] == site_probe.TOR_BROWSER_HEADERS
    assert onion_call.kwargs["proxies"]["http"] == "socks5h://monitor:x@tor-proxy:9050"
    assert clearnet_call.kwargs["proxies"] != onion_call.kwargs["proxies"]
    assert clearnet_call.kwargs["proxies"] != second_exit_call.kwargs["proxies"]


def test_a_failed_tor_visit_is_tried_again_on_a_new_circuit():
    patched, session = _tor_answers(
        requests.ConnectionError("circuit failed"), (200, {}, b"ok")
    )
    with patched:
        probe = site_probe.probe_through_tor("http://abc.onion", tries=3)
    assert probe.outcome is Outcome.UP
    assert session.get.call_count == 2


def test_tor_access_is_the_best_answer_of_a_few_circuits():
    challenge = (403, {"cf-mitigated": "challenge"}, b"")
    refused = (403, {}, b"Access denied")
    for answers, access in (
        ([challenge, (200, {}, b"home")], TorAccess.OPEN),
        ([challenge, refused, challenge], TorAccess.CHALLENGE),
        ([refused, requests.ConnectionError("reset"), refused], TorAccess.BLOCKED),
    ):
        patched, _ = _tor_answers(*answers)
        with patched:
            assert site_probe.tor_access("https://site.test") is access
    nothing = Probe(Outcome.UNKNOWN)
    with patch.object(site_probe, "probe_through_tor", return_value=nothing):
        assert site_probe.tor_access("https://site.test") is None
