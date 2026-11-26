from unittest.mock import MagicMock, patch

from pyworker.tasks import suggestion_cleanup as cleanup
from pyworker.utils.site_probe import Outcome, Probe


def test_host_of_keeps_web_hosts_only():
    assert cleanup.host_of("https://www.Example.com/path") == "example.com"
    assert cleanup.host_of("example.com") == "example.com"
    assert cleanup.host_of("http://abc.onion") is None
    assert cleanup.host_of("http://abc.i2p") is None
    assert cleanup.host_of("ftp://example.com") is None


def test_site_is_down_reads_the_probe():
    for outcome, down in (
        (Outcome.UP, False),
        (Outcome.DOWN, True),
        (Outcome.UNKNOWN, None),
    ):
        with patch.object(cleanup, "probe_site", return_value=Probe(outcome)):
            assert cleanup.site_is_down("https://site.test") is down


def _task(queries, dry_run=False):
    task = cleanup.SuggestionCleanupTask(dry_run=dry_run)
    task.logger = MagicMock()
    return task, patch.object(cleanup, "run_db_query", side_effect=queries)


def test_a_suggestion_with_the_domain_of_a_listed_service_closes_as_a_duplicate():
    listed = [
        {"id": 1, "name": "Real", "slug": "real", "serviceUrls": ["https://real.com"]}
    ]
    pending = [
        {"id": 10, "serviceId": 2, "serviceUrls": ["https://www.real.com/"]},
        {"id": 11, "serviceId": 3, "serviceUrls": ["https://other.com"]},
        {"id": 12, "serviceId": 1, "serviceUrls": ["https://real.com"]},
    ]
    task, queries = _task([listed, pending])
    with queries:
        closures = task._same_domain()
    assert [closure[0] for closure in closures] == [10]
    assert "kycnot.me/service/real" in closures[0][2]


def test_pages_on_shared_platforms_only_match_the_same_page():
    listed = [
        {
            "id": 1,
            "name": "Bot A",
            "slug": "bot-a",
            "serviceUrls": ["https://t.me/bot_a", "https://github.com/org-a"],
        }
    ]
    pending = [
        {"id": 10, "serviceId": 2, "serviceUrls": ["https://t.me/bot_b"]},
        {"id": 11, "serviceId": 3, "serviceUrls": ["https://github.com/org-b/"]},
        {"id": 12, "serviceId": 4, "serviceUrls": ["https://t.me/Bot_A/"]},
    ]
    task, queries = _task([listed, pending])
    with queries:
        assert [closure[0] for closure in task._same_domain()] == [12]


def test_a_similar_name_alone_never_closes_a_suggestion():
    listed = [
        {
            "id": 1,
            "name": "Swapper",
            "slug": "swapper",
            "serviceUrls": ["https://swapper.io"],
        }
    ]
    pending = [
        {"id": 10, "serviceId": 2, "serviceUrls": ["https://swapper-exchange.com"]}
    ]
    task, queries = _task([listed, pending])
    with queries:
        assert task._same_domain() == []


def test_a_run_records_nothing_when_listed_services_fail_too():
    task, queries = _task(
        [[{"serviceUrls": [f"https://listed{i}.test"]} for i in range(5)]]
    )
    with (
        queries,
        patch.object(cleanup, "site_is_down", return_value=True),
        patch.object(cleanup, "get_db_connection") as connection,
    ):
        summary = task._check_sites()
    assert summary == {"checked": 0, "down": 0, "recorded": 0}
    connection.assert_not_called()


def test_a_site_with_one_working_address_is_up_and_hidden_sites_are_skipped():
    services = [
        {
            "id": 1,
            "serviceUrls": ["https://down.test", "https://up.test"],
            "reachabilityCheckedAt": None,
        },
        {"id": 2, "serviceUrls": ["http://only.onion"], "reachabilityCheckedAt": None},
    ]
    task, queries = _task([services], dry_run=True)
    with (
        queries,
        patch.object(task, "_network_is_up", return_value=True),
        patch.object(
            cleanup, "site_is_down", side_effect=lambda url: url == "https://down.test"
        ),
    ):
        summary = task._check_sites()
    assert summary == {"checked": 1, "down": 0, "recorded": 0}


def test_a_dry_run_closes_nothing():
    task, queries = _task([[{"id": 7}], [], [], [], [], [], []], dry_run=True)
    with (
        queries,
        patch.object(task, "_close") as close,
        patch.object(task, "_dead_sites", return_value=[(5, "dead site", "m")]),
        patch.object(task, "_check_sites", return_value={}),
    ):
        results = task.run()
    close.assert_not_called()
    assert results["by_reason"] == {"dead site": 1}
