from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from pyworker.tasks import site_monitor as monitor
from pyworker.utils.site_probe import Outcome, Probe, TorAccess

UP = Probe(Outcome.UP, 200)
DOWN = Probe(Outcome.DOWN)
UNKNOWN = Probe(Outcome.UNKNOWN)


def _site(site_id=1, status="UP", failed_rounds=0, url="https://site.test"):
    return {
        "id": site_id,
        "url": url,
        "status": status,
        "failedRounds": failed_rounds,
        "onionUrls": ["http://listed.onion"],
    }


def _task():
    task = monitor.SiteMonitorTask()
    task.logger = MagicMock()
    return task


def test_web_and_onion_addresses_are_monitored_and_the_rest_is_skipped():
    services = [
        {
            "id": 7,
            "serviceUrls": [
                "https://site.test",
                "http://wrong-list.onion",
                "http://site.i2p",
                "not a url",
            ],
            "onionUrls": ["http://abc.onion", "https://not-an-onion.test"],
        }
    ]
    assert monitor.wanted_sites(services) == {
        (7, "https://site.test", "CLEARNET"),
        (7, "http://abc.onion", "ONION"),
    }


def test_a_site_turns_down_only_after_failed_rounds_in_a_row():
    assert monitor.next_state(_site(failed_rounds=0), DOWN) == ("UP", 1)
    assert monitor.next_state(_site(failed_rounds=1), DOWN) == ("UP", 2)
    assert monitor.next_state(_site(failed_rounds=2), DOWN) == ("DOWN", 3)
    assert monitor.next_state(_site(status="UNKNOWN"), DOWN) == ("UNKNOWN", 1)
    assert monitor.next_state(_site(status="DOWN", failed_rounds=40), UP) == ("UP", 0)


def test_a_round_where_most_sites_fail_is_not_trusted():
    def trusted(probes, status="UP"):
        return monitor.round_is_trustworthy(
            [_site(status=status)] * len(probes), probes
        )

    assert trusted([UP] * 6 + [DOWN] * 6)
    assert not trusted([UP] * 5 + [DOWN] * 7)
    # Too few sites to tell our fault from theirs, and unknown answers judge nothing.
    assert trusted([DOWN] * 3)
    assert trusted([UNKNOWN] * 30 + [DOWN] * 3)


def test_sites_already_down_do_not_make_a_round_untrusted():
    sites = [_site(status="DOWN")] * 40 + [_site(status="UP")] * 12
    assert monitor.round_is_trustworthy(sites, [DOWN] * 40 + [UP] * 11 + [DOWN])
    assert not monitor.round_is_trustworthy(sites, [DOWN] * 40 + [UP] * 5 + [DOWN] * 7)


def test_an_untrusted_round_records_nothing():
    task = _task()
    sites = [_site(site_id) for site_id in range(12)]
    with patch.object(monitor, "get_db_connection") as connection:
        summary = task._run_round(sites, lambda site: DOWN, workers=2)
    connection.assert_not_called()
    assert summary == {"checked": 12, "down": 12, "unknown": 0, "recorded": 0}


def test_unknown_answers_are_not_recorded():
    task = _task()
    answers = {1: UP, 2: UNKNOWN, 3: DOWN}
    with (
        patch.object(monitor, "get_db_connection"),
        patch.object(task, "_record") as record,
    ):
        summary = task._run_round(
            [_site(1), _site(2), _site(3)], lambda site: answers[site["id"]], workers=1
        )
    assert [call.args[1]["id"] for call in record.call_args_list] == [1, 3]
    assert summary["recorded"] == 2


def test_a_failure_must_repeat_through_tor_before_it_counts():
    task = _task()
    with (
        patch.object(monitor, "run_db_query", return_value=[_site()]),
        patch.object(monitor, "probe_site", return_value=DOWN),
        patch.object(monitor, "probe_through_tor", return_value=UP) as through_tor,
        patch.object(task, "_run_round", side_effect=lambda sites, visit, _: visit),
    ):
        visit = task._check_clearnet(tor_ready=True)
        assert visit(_site()) is UP
        through_tor.return_value = DOWN
        assert visit(_site()) is DOWN
        visit = task._check_clearnet(tor_ready=False)
        through_tor.reset_mock()
        assert visit(_site()) is DOWN
        through_tor.assert_not_called()


def _recorded(probe, site=None):
    cursor = MagicMock()
    _task()._record(cursor, site or _site(), probe)
    state_update, day_tally = cursor.execute.call_args_list
    return state_update.args[1], day_tally.args[1]


def test_a_visit_is_recorded_with_what_stands_in_front_of_the_site():
    walled = Probe(Outcome.UP, 503, "CLOUDFLARE", True, "new.onion")
    state, tally = _recorded(walled)
    assert state == {
        "id": 1,
        "status": "UP",
        "failed_rounds": 0,
        "answered": True,
        "front": "CLOUDFLARE",
        "bot_wall": True,
        "announced": "new.onion",
    }
    assert tally == (1, 0)


def test_an_onion_the_listing_already_has_is_not_reported_as_new():
    state, _ = _recorded(Probe(Outcome.UP, 200, onion_location="listed.onion"))
    assert state["announced"] is None


def test_a_failed_connection_keeps_the_known_facts_and_counts_a_failure():
    state, tally = _recorded(DOWN, _site(failed_rounds=2))
    assert (state["status"], state["failed_rounds"]) == ("DOWN", 3)
    assert state["answered"] is False
    assert tally == (1, 1)


def test_an_onion_suggestion_asks_for_a_manual_edit():
    notes = monitor.onion_suggestion_notes(
        ["http://dead.onion"], [("https://site.test", "new.onion")]
    )
    assert notes.startswith(monitor.ONION_SUGGESTION_PREFIX)
    assert "http://dead.onion has not answered for 7 days or more" in notes
    assert "https://site.test announces new.onion" in notes
    assert notes.endswith("a suggestion cannot change addresses.")


def test_one_suggestion_is_filed_per_service():
    task = _task()
    rows = [
        {
            "serviceId": 1,
            "url": "http://a.onion",
            "network": "ONION",
            "announcedOnion": None,
        },
        {
            "serviceId": 1,
            "url": "https://one.test",
            "network": "CLEARNET",
            "announcedOnion": "b.onion",
        },
        {
            "serviceId": 2,
            "url": "http://c.onion",
            "network": "ONION",
            "announcedOnion": None,
        },
    ]
    with (
        patch.object(monitor, "run_db_query", return_value=rows),
        patch.object(monitor, "ensure_bot_user", return_value=9),
        patch.object(monitor, "get_db_connection") as connection,
    ):
        assert task._suggest_onion_fixes() == 2
    cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
    filed = cursor.executemany.call_args.args[1]
    assert [(user_id, service_id) for _, user_id, service_id in filed] == [
        (9, 1),
        (9, 2),
    ]
    assert "http://a.onion" in filed[0][0] and "b.onion" in filed[0][0]


def test_no_suggestion_is_filed_when_nothing_is_wrong():
    task = _task()
    with (
        patch.object(monitor, "run_db_query", return_value=[]),
        patch.object(monitor, "ensure_bot_user") as bot,
    ):
        assert task._suggest_onion_fixes() == 0
    bot.assert_not_called()


def test_an_onion_known_to_be_down_gets_one_try():
    task = _task()
    with (
        patch.object(monitor, "run_db_query", return_value=[]),
        patch.object(monitor, "probe_through_tor", return_value=DOWN) as through_tor,
        patch.object(task, "_run_round", side_effect=lambda sites, visit, _: visit),
    ):
        visit = task._check_onions()
        visit(_site(status="DOWN", url="http://dead.onion"))
        visit(_site(status="UP", url="http://live.onion"))
    assert [call.kwargs["tries"] for call in through_tor.call_args_list] == [
        1,
        monitor.ONION_TRIES,
    ]


def _tor_access_run(answer, tor_ready=True):
    task = _task()
    with (
        patch.object(monitor, "run_db_query", return_value=[_site(1), _site(2)]),
        patch.object(monitor, "tor_access", side_effect=[answer, None]),
        patch.object(monitor, "tor_is_ready", return_value=tor_ready),
        patch.object(monitor, "get_db_connection") as connection,
    ):
        summary = task._check_tor_access()
    return summary, connection


def test_every_tor_checked_site_is_stamped_even_without_an_answer():
    summary, connection = _tor_access_run(TorAccess.OPEN)
    cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
    assert cursor.executemany.call_args.args[1] == [("OPEN", 1), (None, 2)]
    assert summary == {"checked": 2, "recorded": 1}


def test_tor_answers_are_dropped_when_tor_died_during_the_slice():
    summary, connection = _tor_access_run(TorAccess.BLOCKED, tor_ready=False)
    connection.assert_not_called()
    assert summary == {"checked": 2, "recorded": 0}


def _connection_where_lock_is(free: bool):
    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = (free,)
    return connection


def test_a_run_is_skipped_while_another_one_holds_the_lock():
    task = _task()
    connection = _connection_where_lock_is(free=False)
    with (
        patch.object(monitor, "get_db_connection") as get_connection,
        patch.object(task, "_run_checks") as run_checks,
    ):
        get_connection.return_value.__enter__.return_value = connection
        assert task.run() == {"skipped": True}
    run_checks.assert_not_called()
    assert connection.execute.call_count == 1


def test_the_lock_is_released_even_when_the_run_fails():
    task = _task()
    connection = _connection_where_lock_is(free=True)
    with (
        patch.object(monitor, "get_db_connection") as get_connection,
        patch.object(task, "_run_checks", side_effect=RuntimeError("boom")),
    ):
        get_connection.return_value.__enter__.return_value = connection
        with pytest.raises(RuntimeError):
            task.run()
    assert "pg_advisory_unlock" in connection.execute.call_args.args[0]


def test_staff_are_told_when_the_monitor_posts_an_offline_or_a_back_online_event():
    task = _task()
    with patch.object(monitor, "get_db_connection") as connection:
        cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [[(41,), (42,)], [(43,)]]
        assert task._post_events() == {"opened": 2, "closed": 1}
    notified_of_events = [
        call.args[1]
        for call in cursor.execute.call_args_list
        if "'EVENT_CREATED'" in call.args[0]
    ]
    assert notified_of_events == [([41, 42], "monitor:view"), ([43], "monitor:view")]


def test_nobody_is_notified_of_an_event_when_the_monitor_posted_none():
    task = _task()
    with patch.object(monitor, "get_db_connection") as connection:
        cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = []
        cursor.rowcount = 0
        assert task._post_events() == {"opened": 0, "closed": 0}
    assert not any(
        "'EVENT_CREATED'" in call.args[0] for call in cursor.execute.call_args_list
    )


def test_scam_listings_are_left_out_of_every_query_that_picks_services():
    task = _task()
    with (
        patch.object(monitor, "run_db_query", return_value=[]) as query,
        patch.object(monitor, "ensure_bot_user", return_value=9),
        patch.object(monitor, "get_db_connection") as connection,
    ):
        cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = []
        cursor.rowcount = 0
        task._sync_sites()
        task._post_events()
        task._suggest_onion_fixes()
        task._remind_staff_of_long_outages()
    statements = [call.args[0] for call in query.call_args_list] + [
        call.args[0] for call in cursor.execute.call_args_list
    ]
    # Closing an event picks nothing: it only reaches services that still have monitored sites.
    picking_services = [
        sql
        for sql in statements
        if '"Service" s' in sql and 'UPDATE "Event"' not in sql
    ]
    assert len(picking_services) == 5
    assert all(monitor.MONITORED_SERVICE in sql for sql in picking_services)


def test_the_long_outage_reminder_is_due_for_one_day_and_only_while_the_site_is_down():
    task = _task()
    with patch.object(monitor, "get_db_connection") as connection:
        cursor = connection.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.rowcount = 5
        assert task._remind_staff_of_long_outages() == 5
    sql, params = cursor.execute.call_args.args
    for condition in (
        "INTERVAL '14 days'",
        "INTERVAL '15 days'",
        "e.origin = 'MONITOR'",
        'e."endedAt" IS NULL',
        'e."deletedAt" IS NULL',
        "e.visible",
        "NOT r.reachable",
        monitor.MONITORED_SERVICE,
    ):
        assert condition in sql
    assert params == {"offline_title": "Website offline", "capability": "monitor:view"}


def test_the_web_app_names_the_same_number_of_days_in_the_reminder():
    site_status = (
        Path(__file__).resolve().parents[2] / "web" / "src" / "lib" / "siteStatus.ts"
    )
    if not site_status.is_file():
        pytest.skip(f"{site_status} is not part of this checkout")
    assert (
        f"export const SITE_STILL_DOWN_DAYS = {monitor.STILL_DOWN_AFTER_DAYS}\n"
        in site_status.read_text()
    )
