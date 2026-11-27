"""
Visits the sites of public services and records what it finds: whether each address answers, what stands in front of
it, how it treats visitors from Tor, and the daily tally behind the uptime figures. A service that stays unreachable
gets a public "Website offline" event, closed again when the site returns.
"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Set, Tuple
from urllib.parse import urlsplit

from pyworker.database import ensure_bot_user, get_db_connection, run_db_query
from pyworker.tasks.base import Task
from pyworker.utils.site_probe import (
    Outcome,
    Probe,
    probe_site,
    probe_through_tor,
    tor_access,
    tor_is_ready,
)

# One failed visit proves little, so a site only turns DOWN after this many failed rounds in a row.
DOWN_AFTER_ROUNDS = 3
ONION_INTERVAL_MINUTES = 25
ONION_TRIES = 3
TOR_ACCESS_INTERVAL_HOURS = 24
# The Tor test is slow, so each round takes a slice and the whole list is covered over a few hours.
TOR_ACCESS_PER_RUN = 30
CLEARNET_WORKERS = 24
TOR_WORKERS = 16
# When most sites fail in one round the fault is ours, and the round records nothing.
MIN_SITES_TO_JUDGE_A_ROUND = 10
OFFLINE_EVENT_AFTER_HOURS = 24
# A site that flaps should not post "back online" and "offline" in turns.
ONLINE_EVENT_AFTER_MINUTES = 60
HISTORY_DAYS = 400
# An onion address must stay down this long before staff are asked to remove it.
DEAD_ONION_AFTER_DAYS = 7
# After a suggestion, the same service is left alone this long, so a declined one is not filed again every round.
ONION_SUGGESTION_COOLDOWN_DAYS = 30
ONION_SUGGESTION_PREFIX = "Site monitor:"
OFFLINE_TITLE = "Website offline"
ONLINE_TITLE = "Website back online"
RUN_LOCK_NAME = "pyworker.site_monitor"
# A scam listing stays public as a warning, but its sites are not watched: an uptime figure or a "back online" event
# would read as good news about it.
MONITORED_SERVICE = """s."serviceVisibility" = 'PUBLIC' AND s."verificationStatus" <> 'VERIFICATION_FAILED'"""
# Mirrors monitor:view in web/src/constants/capabilities.ts.
MONITOR_CAPABILITY = "monitor:view"
# Staff are reminded once when an outage has lasted this long. Mirrors SITE_STILL_DOWN_DAYS in
# web/src/lib/siteStatus.ts.
STILL_DOWN_AFTER_DAYS = 14

# What the sites of each service add up to: reachable when any address answers.
SERVICE_REACH = """
    SELECT ss."serviceId",
      bool_or(ss.status = 'UP') AS reachable,
      bool_or(ss.status = 'DOWN') AS has_down,
      max(ss."statusSince") FILTER (WHERE ss.status = 'DOWN') AS down_since,
      min(ss."statusSince") FILTER (WHERE ss.status = 'UP') AS up_since
    FROM "ServiceSite" ss GROUP BY ss."serviceId"
"""

Site = Dict[str, Any]
WantedSite = Tuple[int, str, str]


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


def wanted_sites(services: List[Dict[str, Any]]) -> Set[WantedSite]:
    """The addresses to monitor: web addresses on the clearnet, and onion addresses. I2P has no proxy here."""
    wanted: Set[WantedSite] = set()
    for service in services:
        for url in service["serviceUrls"]:
            host = _host(url)
            if host and not host.endswith((".onion", ".i2p")):
                wanted.add((service["id"], url, "CLEARNET"))
        for url in service["onionUrls"]:
            if _host(url).endswith(".onion"):
                wanted.add((service["id"], url, "ONION"))
    return wanted


def next_state(site: Site, probe: Probe) -> Tuple[str, int]:
    """The status and failed-round count after a visit that said something."""
    if probe.outcome == Outcome.UP:
        return "UP", 0
    failed_rounds = site["failedRounds"] + 1
    is_down = failed_rounds >= DOWN_AFTER_ROUNDS
    return ("DOWN" if is_down else site["status"]), failed_rounds


def onion_suggestion_notes(dead: List[str], announced: List[Tuple[str, str]]) -> str:
    """The note of a suggestion about a service's onion addresses. Addresses are never changed from a suggestion,
    so the note asks a moderator to edit the listing by hand."""
    lines = [
        f"{ONION_SUGGESTION_PREFIX} the onion addresses of this listing need a look."
    ]
    for url in dead:
        lines.append(
            f"- {url} has not answered for {DEAD_ONION_AFTER_DAYS} days or more. Remove it if it is gone for good."
        )
    for site_url, onion in announced:
        lines.append(
            f"- {site_url} announces {onion} (Onion-Location header), which the listing lacks. "
            "Add it after checking it is theirs."
        )
    lines.append("Edit the service by hand: a suggestion cannot change addresses.")
    return "\n".join(lines)


def round_is_trustworthy(sites: List[Site], probes: List[Probe]) -> bool:
    """Whether a round's failures can be blamed on the sites. Sites already down are left out: they fail every
    round and say nothing about our own connection."""
    judged = [
        probe
        for site, probe in zip(sites, probes)
        if site["status"] != "DOWN" and probe.outcome != Outcome.UNKNOWN
    ]
    down = sum(1 for probe in judged if probe.outcome == Outcome.DOWN)
    return len(judged) < MIN_SITES_TO_JUDGE_A_ROUND or down * 2 <= len(judged)


@contextmanager
def single_run_lock() -> Iterator[bool]:
    """Yields False when another run holds the lock. Two runs at once would count every failure and visit twice."""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT pg_try_advisory_lock(hashtext(%s))", (RUN_LOCK_NAME,)
        ).fetchone()
        conn.commit()
        is_locked = bool(row and row[0])
        try:
            yield is_locked
        finally:
            # The lock belongs to the session, and the pool would keep it alive with the connection.
            if is_locked:
                conn.execute(
                    "SELECT pg_advisory_unlock(hashtext(%s))", (RUN_LOCK_NAME,)
                )
                conn.commit()


class SiteMonitorTask(Task):
    def __init__(self) -> None:
        super().__init__("site_monitor")

    def run(self) -> Dict[str, Any]:
        with single_run_lock() as is_only_run:
            if not is_only_run:
                self.logger.warning(
                    "Another site monitor run is in progress; skipping this one"
                )
                return {"skipped": True}
            return self._run_checks()

    def _run_checks(self) -> Dict[str, Any]:
        results: Dict[str, Any] = {"sites": self._sync_sites()}
        tor_ready = tor_is_ready()
        results["clearnet"] = self._check_clearnet(tor_ready)
        if tor_ready:
            results["onion"] = self._check_onions()
            results["tor_access"] = self._check_tor_access()
        results["events"] = self._post_events()
        results["onion_suggestions"] = self._suggest_onion_fixes()
        self._prune_history()
        results["reminders"] = self._remind_staff_of_long_outages()
        self.logger.info(f"Site monitor: {results}")
        return results

    def _sync_sites(self) -> Dict[str, int]:
        services = run_db_query(
            f'SELECT s.id, s."serviceUrls", s."onionUrls" FROM "Service" s WHERE {MONITORED_SERVICE}'
        )
        wanted = wanted_sites(services)
        monitored_ids = [service["id"] for service in services]
        existing = {
            (row["serviceId"], row["url"]): row["id"]
            for row in run_db_query(
                'SELECT id, "serviceId", url FROM "ServiceSite" WHERE "serviceId" = ANY(%s::int[])',
                (monitored_ids,),
            )
        }
        wanted_keys = {(service_id, url) for service_id, url, _ in wanted}
        added = [site for site in wanted if (site[0], site[1]) not in existing]
        removed = [
            site_id for key, site_id in existing.items() if key not in wanted_keys
        ]
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                cursor.executemany(
                    """
                    INSERT INTO "ServiceSite" ("serviceId", url, network)
                    VALUES (%s, %s, %s::"SiteNetwork")
                    ON CONFLICT ("serviceId", url) DO NOTHING
                    """,
                    added,
                )
                cursor.execute(
                    'DELETE FROM "ServiceSite" WHERE id = ANY(%s::int[])', (removed,)
                )
                # Nothing visits a service the monitor stopped covering, so its last status would stay on show.
                cursor.execute(
                    f"""
                    DELETE FROM "ServiceSite" ss USING "Service" s
                    WHERE s.id = ss."serviceId" AND NOT ({MONITORED_SERVICE})
                    """
                )
                uncovered = cursor.rowcount
            conn.commit()
        return {"added": len(added), "removed": len(removed) + uncovered}

    def _clearnet_sites(self) -> List[Site]:
        return run_db_query(
            """
            SELECT ss.id, ss.url, ss.status, ss."failedRounds", s."onionUrls"
            FROM "ServiceSite" ss JOIN "Service" s ON s.id = ss."serviceId"
            WHERE ss.network = 'CLEARNET'
            ORDER BY ss.id
            """
        )

    def _due_onion_sites(self) -> List[Site]:
        return run_db_query(
            f"""
            SELECT ss.id, ss.url, ss.status, ss."failedRounds", s."onionUrls"
            FROM "ServiceSite" ss JOIN "Service" s ON s.id = ss."serviceId"
            WHERE ss.network = 'ONION'
              AND (ss."lastCheckedAt" IS NULL
                OR ss."lastCheckedAt" < NOW() - INTERVAL '{ONION_INTERVAL_MINUTES} minutes')
            ORDER BY ss.id
            """
        )

    def _check_clearnet(self, tor_ready: bool) -> Dict[str, int]:
        def visit(site: Site) -> Probe:
            probe = probe_site(site["url"])
            if probe.outcome != Outcome.DOWN or not tor_ready:
                return probe
            # A site that only refuses our server is not down, so a failure has to repeat from somewhere else.
            through_tor = probe_through_tor(site["url"])
            return through_tor if through_tor.outcome == Outcome.UP else probe

        return self._run_round(self._clearnet_sites(), visit, CLEARNET_WORKERS)

    def _check_onions(self) -> Dict[str, int]:
        def visit(site: Site) -> Probe:
            # A dead onion address can take minutes to fail, so one already known to be down gets a single try:
            # one answer is enough to bring it back.
            tries = 1 if site["status"] == "DOWN" else ONION_TRIES
            return probe_through_tor(site["url"], tries=tries)

        return self._run_round(self._due_onion_sites(), visit, TOR_WORKERS)

    def _run_round(
        self, sites: List[Site], visit: Callable[[Site], Probe], workers: int
    ) -> Dict[str, int]:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            probes = list(pool.map(visit, sites))
        summary = {
            "checked": len(sites),
            "down": sum(1 for probe in probes if probe.outcome == Outcome.DOWN),
            "unknown": sum(1 for probe in probes if probe.outcome == Outcome.UNKNOWN),
            "recorded": 0,
        }
        if not round_is_trustworthy(sites, probes):
            self.logger.warning("Most sites failed at once; recording nothing")
            return summary
        said_something = [
            (site, probe)
            for site, probe in zip(sites, probes)
            if probe.outcome != Outcome.UNKNOWN
        ]
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                for site, probe in said_something:
                    self._record(cursor, site, probe)
            conn.commit()
        summary["recorded"] = len(said_something)
        return summary

    def _record(self, cursor: Any, site: Site, probe: Probe) -> None:
        status, failed_rounds = next_state(site, probe)
        listed_onions = {_host(url) for url in site["onionUrls"]}
        announced = probe.onion_location
        unlisted_onion = announced if announced not in listed_onions else None
        # A failed connection says nothing about what stands in front of the site, so those facts keep their value.
        answered = probe.status is not None
        cursor.execute(
            """
            UPDATE "ServiceSite" SET
              "lastCheckedAt" = NOW(),
              "failedRounds" = %(failed_rounds)s,
              "statusSince" = CASE WHEN status = %(status)s::"SiteStatus" THEN "statusSince" ELSE NOW() END,
              status = %(status)s::"SiteStatus",
              front = CASE WHEN %(answered)s THEN %(front)s::"SiteFront" ELSE front END,
              "botWall" = CASE WHEN %(answered)s THEN %(bot_wall)s ELSE "botWall" END,
              "announcedOnion" = CASE WHEN %(answered)s THEN %(announced)s ELSE "announcedOnion" END
            WHERE id = %(id)s
            """,
            {
                "id": site["id"],
                "status": status,
                "failed_rounds": failed_rounds,
                "answered": answered,
                "front": probe.front,
                "bot_wall": probe.bot_wall,
                "announced": unlisted_onion,
            },
        )
        cursor.execute(
            """
            INSERT INTO "ServiceSiteDay" ("siteId", day, checks, failures)
            VALUES (%s, (NOW() AT TIME ZONE 'UTC')::date, 1, %s)
            ON CONFLICT ("siteId", day) DO UPDATE SET
              checks = "ServiceSiteDay".checks + 1,
              failures = "ServiceSiteDay".failures + EXCLUDED.failures
            """,
            (site["id"], 1 if probe.outcome == Outcome.DOWN else 0),
        )

    def _check_tor_access(self) -> Dict[str, int]:
        sites = run_db_query(
            f"""
            SELECT ss.id, ss.url
            FROM "ServiceSite" ss JOIN "Service" s ON s.id = ss."serviceId"
            WHERE ss.network = 'CLEARNET' AND ss.status = 'UP'
              AND (ss."torCheckedAt" IS NULL
                OR ss."torCheckedAt" < NOW() - INTERVAL '{TOR_ACCESS_INTERVAL_HOURS} hours')
            ORDER BY ss."torCheckedAt" NULLS FIRST, ss.id
            LIMIT {TOR_ACCESS_PER_RUN}
            """
        )
        with ThreadPoolExecutor(max_workers=TOR_WORKERS) as pool:
            answers = list(pool.map(lambda site: tor_access(site["url"]), sites))
        # A Tor proxy that died halfway looks like a block, so the whole slice is dropped and tried again later.
        if not sites or not tor_is_ready():
            return {"checked": len(sites), "recorded": 0}
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                # Every site is stamped, answer or not: one that never answers would otherwise stay first in
                # line and starve the rest.
                cursor.executemany(
                    """
                    UPDATE "ServiceSite" SET
                      "torAccess" = COALESCE(%s::"SiteTorAccess", "torAccess"),
                      "torCheckedAt" = NOW()
                    WHERE id = %s
                    """,
                    [
                        (access.value if access else None, site["id"])
                        for site, access in zip(sites, answers)
                    ],
                )
            conn.commit()
        return {"checked": len(sites), "recorded": sum(1 for a in answers if a)}

    def _post_events(self) -> Dict[str, int]:
        """Opens an offline event for services unreachable at every address we could check, and closes it once one
        address answers again.

        Moderators stay in charge: an offline event of theirs stops the monitor from posting its own and is never
        closed for them, and an event they ended or deleted during an outage is not posted again."""
        offline_event_of_this_outage = """
            SELECT 1 FROM "Event" e
            WHERE e."serviceId" = s.id AND e.title = %(offline_title)s
              AND ((e."endedAt" IS NULL AND e."deletedAt" IS NULL) OR e."createdAt" > r.down_since)
        """
        titles = {"offline_title": OFFLINE_TITLE, "online_title": ONLINE_TITLE}
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    f"""
                    INSERT INTO "Event"
                      ("serviceId", title, content, type, class, sentiment, origin, "startedAt", visible)
                    SELECT s.id, %(offline_title)s,
                      'Our monitor has not been able to reach the ' || s.name || ' website since '
                        || to_char(r.down_since, 'FMMonth FMDD, YYYY')
                        || '. We check every 10 minutes and will post here when it is back.',
                      'WARNING', 'EVENT', 'NEGATIVE', 'MONITOR', r.down_since, TRUE
                    FROM "Service" s JOIN ({SERVICE_REACH}) r ON r."serviceId" = s.id
                    WHERE {MONITORED_SERVICE} AND r.has_down AND NOT r.reachable
                      AND r.down_since < NOW() - INTERVAL '{OFFLINE_EVENT_AFTER_HOURS} hours'
                      AND NOT EXISTS ({offline_event_of_this_outage})
                    RETURNING id
                    """,
                    titles,
                )
                opened_event_ids = [row[0] for row in cursor.fetchall()]
                self._notify_staff(cursor, opened_event_ids)
                cursor.execute(
                    f"""
                    WITH closed AS (
                      UPDATE "Event" e SET "endedAt" = NOW(), "updatedAt" = NOW()
                      FROM "Service" s JOIN ({SERVICE_REACH}) r ON r."serviceId" = s.id
                      WHERE e."serviceId" = s.id AND e.title = %(offline_title)s AND e.origin = 'MONITOR'
                        AND e."endedAt" IS NULL AND e."deletedAt" IS NULL
                        AND r.reachable
                        AND r.up_since < NOW() - INTERVAL '{ONLINE_EVENT_AFTER_MINUTES} minutes'
                      RETURNING e."serviceId", e."startedAt", s.name
                    )
                    INSERT INTO "Event"
                      ("serviceId", title, content, type, class, sentiment, origin, "startedAt", "endedAt", visible)
                    SELECT "serviceId", %(online_title)s,
                      'The ' || name || ' website answers again. It had been offline since '
                        || to_char("startedAt", 'FMMonth FMDD, YYYY') || '.',
                      -- The same start and end mark a point in time, not something still going on.
                      'NORMAL', 'EVENT', 'POSITIVE', 'MONITOR', NOW(), NOW(), TRUE
                    FROM closed
                    RETURNING id
                    """,
                    titles,
                )
                online_event_ids = [row[0] for row in cursor.fetchall()]
                self._notify_staff(cursor, online_event_ids)
            conn.commit()
        return {"opened": len(opened_event_ids), "closed": len(online_event_ids)}

    def _notify_staff(self, cursor: Any, event_ids: List[int]) -> None:
        """Tells admins and holders of the monitor capability about events the monitor just posted. The trigger on
        the event has told the followers of the service by now, so a staff member who follows it is not told twice."""
        if not event_ids:
            return
        cursor.execute(
            """
            INSERT INTO "Notification" ("userId", type, "aboutServiceId", "aboutEventId")
            SELECT u.id, 'EVENT_CREATED', e."serviceId", e.id
            FROM "Event" e CROSS JOIN "User" u
            WHERE e.id = ANY(%s::int[])
              AND (u.admin OR %s = ANY(u.capabilities))
              AND NOT EXISTS (
                SELECT 1 FROM "Notification" n
                WHERE n."userId" = u.id AND n.type = 'EVENT_CREATED' AND n."aboutEventId" = e.id
              )
            """,
            (event_ids, MONITOR_CAPABILITY),
        )

    def _remind_staff_of_long_outages(self) -> int:
        """Tells staff once when an offline event of the monitor has stayed open for STILL_DOWN_AFTER_DAYS and no
        address answers yet. The reminder is only due during one day, so someone who gets the capability later is
        not told about every old outage at once."""
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    f"""
                    INSERT INTO "Notification" ("userId", type, "aboutServiceId", "aboutEventId")
                    SELECT u.id, 'SERVICE_SITE_STILL_DOWN', e."serviceId", e.id
                    FROM "Event" e
                      JOIN "Service" s ON s.id = e."serviceId"
                      JOIN ({SERVICE_REACH}) r ON r."serviceId" = s.id
                      CROSS JOIN "User" u
                    WHERE e.title = %(offline_title)s AND e.origin = 'MONITOR'
                      AND e."endedAt" IS NULL AND e."deletedAt" IS NULL AND e.visible
                      AND e."startedAt" < NOW() - INTERVAL '{STILL_DOWN_AFTER_DAYS} days'
                      AND e."startedAt" > NOW() - INTERVAL '{STILL_DOWN_AFTER_DAYS + 1} days'
                      AND {MONITORED_SERVICE} AND r.has_down AND NOT r.reachable
                      AND (u.admin OR %(capability)s = ANY(u.capabilities))
                      AND NOT EXISTS (
                        SELECT 1 FROM "Notification" n
                        WHERE n."userId" = u.id AND n.type = 'SERVICE_SITE_STILL_DOWN' AND n."aboutEventId" = e.id
                      )
                    """,
                    {"offline_title": OFFLINE_TITLE, "capability": MONITOR_CAPABILITY},
                )
                reminded = cursor.rowcount
            conn.commit()
        return reminded

    def _suggest_onion_fixes(self) -> int:
        """Files one note-only suggestion per service whose onion addresses look wrong: listed ones that stayed
        down, and ones the site announces that the listing lacks."""
        rows = run_db_query(
            f"""
            SELECT ss."serviceId", ss.url, ss.network, ss."announcedOnion"
            FROM "ServiceSite" ss JOIN "Service" s ON s.id = ss."serviceId"
            WHERE {MONITORED_SERVICE}
              AND ((ss.network = 'ONION' AND ss.status = 'DOWN'
                    AND ss."statusSince" < NOW() - INTERVAL '{DEAD_ONION_AFTER_DAYS} days')
                OR (ss.network = 'CLEARNET' AND ss."announcedOnion" IS NOT NULL))
              AND NOT EXISTS (
                SELECT 1 FROM "ServiceSuggestion" sg
                WHERE sg."serviceId" = s.id AND sg.notes LIKE %s
                  AND (sg.status IN ('PENDING', 'UNDER_REVIEW')
                    OR sg."createdAt" > NOW() - INTERVAL '{ONION_SUGGESTION_COOLDOWN_DAYS} days'))
            ORDER BY ss."serviceId", ss.id
            """,
            (f"{ONION_SUGGESTION_PREFIX}%",),
        )
        if not rows:
            return 0
        by_service: Dict[int, Tuple[List[str], List[Tuple[str, str]]]] = {}
        for row in rows:
            dead, announced = by_service.setdefault(row["serviceId"], ([], []))
            if row["network"] == "ONION":
                dead.append(row["url"])
            else:
                announced.append((row["url"], row["announcedOnion"]))
        bot_user_id = ensure_bot_user()
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                cursor.executemany(
                    """
                    INSERT INTO "ServiceSuggestion" (type, status, notes, "userId", "serviceId", "updatedAt")
                    VALUES ('EDIT_SERVICE', 'PENDING', %s, %s, %s, NOW())
                    """,
                    [
                        (
                            onion_suggestion_notes(dead, announced),
                            bot_user_id,
                            service_id,
                        )
                        for service_id, (dead, announced) in by_service.items()
                    ],
                )
            conn.commit()
        return len(by_service)

    def _prune_history(self) -> None:
        with get_db_connection() as conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    f"""
                    DELETE FROM "ServiceSiteDay"
                    WHERE day < (NOW() AT TIME ZONE 'UTC')::date - {HISTORY_DAYS}
                    """
                )
            conn.commit()
