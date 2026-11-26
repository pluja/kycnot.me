"""
Command line interface for the pyworker package.
"""

import argparse
import logging
import os
import sys
import time
from functools import partial
from typing import List, Optional, Dict, Any

from pyworker.config import config
from pyworker.database import (
    claim_next_scan_job,
    close_db_pool,
    fetch_all_services,
    fetch_services_needing_scan,
    fetch_services_with_legal_documents,
    fetch_services_with_pending_comments,
    mark_scan_job_done,
)
from pyworker.scheduler import TaskScheduler
from .tasks import (
    AffiliationDnsTask,
    CommentModerationTask,
    ContactCleanupTask,
    SuggestionCleanupTask,
    DeepScanTask,
    ForceTriggersTask,
    InactiveUsersTask,
    ServiceScoreRecalculationTask,
    SiteMonitorTask,
)
from pyworker.tasks.deep_scan import REVIEWABLE_STATUSES
from pyworker.utils.app_logging import configure_logging
from pyworker.utils.legal_changes import recheck_service_documents

configure_logging()
logger = logging.getLogger(__name__)

PAUSE_BETWEEN_RECHECKS_SECONDS = 2.0

_DISABLED_SCHEDULE_VALUES = {"", "disabled", "off", "false", "none"}
_TASKS_WITHOUT_SCHEDULER_INSTANCE = {
    "deep_scan",
    "scan_sweep",
    "legal_recheck",
    "service_score_recalc_all",
    "suggestion_cleanup",
    "affiliation_dns",
    "site_monitor",
}


def is_disabled_schedule(schedule: str) -> bool:
    """Return true when a cron env value intentionally disables a task."""
    return schedule.strip().lower() in _DISABLED_SCHEDULE_VALUES


def should_use_scheduler_task_instance(task_name: str) -> bool:
    """Return true when TaskScheduler should instantiate the task class."""
    return task_name not in _TASKS_WITHOUT_SCHEDULER_INSTANCE


def group_task_schedules(
    task_schedules: dict[str, str],
) -> tuple[dict[str, str], list[str]]:
    """Split cron schedules into enabled and intentionally disabled groups."""
    enabled_task_schedules = {
        task_name: schedule
        for task_name, schedule in task_schedules.items()
        if not is_disabled_schedule(schedule)
    }
    disabled_task_names = [
        task_name
        for task_name, schedule in task_schedules.items()
        if is_disabled_schedule(schedule)
    ]
    return enabled_task_schedules, disabled_task_names


def parse_args(args: List[str]) -> argparse.Namespace:
    """
    Parse command line arguments.

    Args:
        args: Command line arguments.

    Returns:
        Parsed arguments.
    """
    parser = argparse.ArgumentParser(description="KYC Not Worker")

    # Global options
    parser.add_argument(
        "--worker",
        action="store_true",
        help="Run in worker mode (schedule tasks to run periodically)",
    )

    # Add subparsers for different tasks
    subparsers = parser.add_subparsers(dest="task", help="Task to run")

    classification_parser = subparsers.add_parser(
        "classify-experiences",
        help="Classify historical posts without changing moderation",
    )
    classification_parser.add_argument("--limit", type=int, default=100)
    classification_parser.add_argument("--after-id", type=int, default=0)

    # Comment moderation task
    moderation_parser = subparsers.add_parser(
        "moderation", help="Moderate pending comments"
    )
    moderation_parser.add_argument(
        "--service-id", type=int, help="Specific service ID to process (optional)"
    )

    # New Service Penalty task
    penalty_parser = subparsers.add_parser(
        "force-triggers",
        help="Force triggers to run under certain conditions",
    )
    penalty_parser.add_argument(
        "--service-id", type=int, help="Specific service ID to process (optional)"
    )

    # Service Score Recalculation task
    score_recalc_parser = subparsers.add_parser(
        "service-score-recalc",
        help="Recalculate service scores based on attribute changes",
    )
    score_recalc_parser.add_argument(
        "--service-id", type=int, help="Specific service ID to process (optional)"
    )
    score_recalc_parser.add_argument(
        "--all",
        action="store_true",
        help="Recalculate scores for all services (ignores --service-id)",
    )

    # Service Score Recalculation task for all services
    subparsers.add_parser(
        "service-score-recalc-all",
        help="Recalculate service scores for all services",
    )

    # Inactive users task
    subparsers.add_parser(
        "inactive-users",
        help="Handle inactive users - send deletion warnings and clean up accounts",
    )

    # Contact cleanup task
    subparsers.add_parser(
        "contact-cleanup",
        help="Delete resolved contact threads past their 30-day retention window",
    )

    subparsers.add_parser(
        "legal-recheck",
        help="Fetch and hash every sweep-covered service's legal documents, no review",
    )

    subparsers.add_parser(
        "affiliation-dns",
        help="Re-check DNS-claimed service affiliations and remove the ones whose record is gone",
    )

    subparsers.add_parser(
        "site-monitor",
        help="Visit the sites of public services and record uptime, CDN and Tor access",
    )

    cleanup_parser = subparsers.add_parser(
        "suggestion-cleanup",
        help="Withdraw stale pending suggestions: dead sites, no reply, already listed",
    )
    cleanup_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Check and list what would be closed without changing anything",
    )

    sweep_parser = subparsers.add_parser(
        "scan-sweep",
        help="Scan services whose legal documents changed since their last scan",
    )
    sweep_parser.add_argument(
        "--limit",
        type=int,
        default=5,
        help="How many services to scan in this run (default 5)",
    )

    deep_scan_parser = subparsers.add_parser(
        "deep-scan",
        help="Deep-scan a service (TOS + KYC + attribute proposals + warnings)",
    )
    deep_scan_parser.add_argument(
        "--service-id",
        type=int,
        help="Specific service ID to scan. If omitted, drains the ServiceScanJob queue.",
    )
    deep_scan_parser.add_argument(
        "--all",
        action="store_true",
        help="Scan every reviewable service instead of draining the queue",
    )
    deep_scan_parser.add_argument(
        "--force",
        action="store_true",
        help="With --all, scan a service even when its legal documents have not changed",
    )
    deep_scan_parser.add_argument(
        "--description",
        action="store_true",
        help="Review only the description from the front page, without reading the terms",
    )

    return parser.parse_args(args)


def run_moderation_task(
    service_id: Optional[int] = None, close_pool: bool = True
) -> int:
    """
    Run the comment moderation task.

    Args:
        service_id: Optional specific service ID to process.

    Returns:
        Exit code.
    """
    logger.info("Starting comment moderation task")

    try:
        services_to_process: List[Dict[str, Any]] = []
        if service_id:
            # Fetch specific service if ID is provided
            # Consider creating a fetch_service_by_id for efficiency if this path is common
            all_services = fetch_all_services()
            services_to_process = [s for s in all_services if s["id"] == service_id]
            if not services_to_process:
                logger.error(
                    f"Service with ID {service_id} not found or does not meet general fetch criteria."
                )
                return 1
            logger.info(f"Processing specifically for service ID: {service_id}")
        else:
            # No specific service ID, fetch only services with pending comments
            logger.info(
                "No specific service ID provided. Querying for services with pending comments."
            )
            services_to_process = fetch_services_with_pending_comments()
            if not services_to_process:
                logger.info(
                    "No services found with pending comments for moderation at this time."
                )
                # Task completed its check, nothing to do.
                # Fall through to common completion log.

        any_service_had_comments_processed = False
        if not services_to_process and not service_id:
            # This case is when no service_id was given AND no services with pending comments were found.
            # Already logged above.
            pass
        elif not services_to_process and service_id:
            # This case should have been caught by the 'return 1' if service_id was specified but not found.
            # If it reaches here, it implies an issue or the service had no pending comments (which the task will handle).
            logger.info(
                f"Service ID {service_id} was specified, but no matching service found or it has no pending items for the task."
            )
        else:
            logger.info(
                f"Identified {len(services_to_process)} service(s) to check for comment moderation."
            )

        # Initialize task and use as context manager
        with CommentModerationTask() as task:  # type: ignore
            for service in services_to_process:
                # The CommentModerationTask.run() method now returns a boolean
                # and handles its own logging regarding finding/processing comments for the service.
                if task.run(service):  # type: ignore
                    logger.info(
                        f"Comment moderation task ran for service {service['name']} (ID: {service['id']}) and processed comments."
                    )
                    any_service_had_comments_processed = True
                else:
                    logger.info(
                        f"Comment moderation task ran for service {service['name']} (ID: {service['id']}), but no new comments were moderated."
                    )

            if services_to_process and not any_service_had_comments_processed:
                logger.info(
                    "Completed iterating through services; no comments were moderated in this run."
                )

        logger.info("Comment moderation task completed")
        return 0
    finally:
        if close_pool:
            # Ensure connection pool is closed even if an error occurs
            close_db_pool()


def run_force_triggers_task(close_pool: bool = True) -> int:
    """
    Runs the force triggers task.

    Returns:
        Exit code.
    """
    logger.info("Starting force triggers task")

    try:
        # Initialize task and use as context manager
        with ForceTriggersTask() as task:  # type: ignore
            success = task.run()  # type: ignore

        if success:
            logger.info("Force triggers task completed successfully.")
            return 0
        else:
            logger.error("Force triggers task failed.")
            return 1
    finally:
        if close_pool:
            # Ensure connection pool is closed even if an error occurs
            close_db_pool()


def run_service_score_recalc_task(
    service_id: Optional[int] = None,
    all_services: bool = False,
    close_pool: bool = True,
) -> int:
    """
    Run the service score recalculation task.

    Args:
        service_id: Optional specific service ID to process.
        all_services: Whether to recalculate scores for all services.

    Returns:
        Exit code.
    """
    logger.info("Starting service score recalculation task")

    try:
        # Initialize task and use as context manager
        with ServiceScoreRecalculationTask() as task:  # type: ignore
            if all_services:
                queued = task.recalculate_all_services()  # type: ignore
                if not queued:
                    logger.warning(
                        "Failed to queue recalculation jobs for all services"
                    )

                # Continuously process queued jobs in batches until none remain
                while True:
                    _ = task.run()  # type: ignore

                    # Check if there are still unprocessed jobs
                    remaining = 0
                    if task.conn:
                        with task.conn.cursor() as cursor:
                            cursor.execute(
                                'SELECT COUNT(*) FROM "ServiceScoreRecalculationJob" WHERE "processedAt" IS NULL'
                            )
                            remaining = cursor.fetchone()[0]

                    if remaining == 0:
                        break

                result = True  # All jobs processed successfully

            else:
                result = task.run(service_id)  # type: ignore

            if result:
                logger.info("Successfully recalculated service scores")
            else:
                logger.warning("Failed to recalculate service scores")

        logger.info("Service score recalculation task completed")
        return 0
    finally:
        if close_pool:
            # Ensure connection pool is closed even if an error occurs
            close_db_pool()


def run_service_score_recalc_all_task(close_pool: bool = True) -> int:
    """
    Run the service score recalculation task for all services.
    """
    return run_service_score_recalc_task(all_services=True, close_pool=close_pool)


def run_legal_recheck_task(close_pool: bool = True) -> int:
    """Fetch and hash the legal documents of every service the sweep covers.

    Runs no review: a document whose text moved advances the service's
    tosChangedAt and the scan sweep takes it from there. Services are read one
    at a time with a pause between them, and one failing never stops the rest.
    """
    logger.info("Starting legal document recheck")

    try:
        services = fetch_services_with_legal_documents()
        failed = 0
        for index, service in enumerate(services):
            if index:
                time.sleep(PAUSE_BETWEEN_RECHECKS_SECONDS)
            service_id = int(service["id"])
            try:
                recheck_service_documents(
                    service_id, list(service["tosUrls"]), service["name"]
                )
            except Exception as e:
                failed += 1
                logger.error(f"Legal recheck failed for service {service_id}: {e}")

        logger.info(
            f"Legal recheck covered {len(services)} service(s), {failed} failed"
        )
        return 0
    except Exception as e:
        logger.error(f"Error in legal recheck task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def run_scan_sweep_task(limit: int = 5, close_pool: bool = True) -> int:
    """Scan the services whose legal documents changed since a scan last ran.

    The limit is a deliberate throttle rather than a performance guard: every
    service qualifies until it has been scanned once, and a reviewer working
    through a queue of fifty in one morning will stop reading them.
    """
    logger.info(f"Starting scan sweep (limit {limit})")

    try:
        services = fetch_services_needing_scan(limit)
        if not services:
            logger.info(
                "No service has changed its legal documents since its last scan"
            )
            return 0

        created = 0
        with DeepScanTask(only_when_actionable=True) as task:  # type: ignore
            for service in services:
                service_id = int(service["id"])
                try:
                    if task.run(service_id):  # type: ignore
                        created += 1
                except Exception as e:
                    logger.error(f"Scan sweep failed for service {service_id}: {e}")

        logger.info(
            f"Scan sweep looked at {len(services)} service(s), "
            f"{created} produced something to review"
        )
        return 0
    except Exception as e:
        logger.error(f"Error in scan sweep task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def _scan_every_service(force: bool) -> int:
    """Scan the whole catalogue, one service at a time.

    Without force this takes the same services the nightly sweep would, so
    re-running it costs nothing for a service whose documents have not moved.
    With force every reviewable service is read again, which is one model call
    each and the way to rebuild reviews from scratch.

    Suggestions are only raised where there is something to decide, as in the
    sweep: a bulk pass that queued one per service would hand a reviewer a list
    nobody works through.
    """
    if force:
        services = [
            service
            for service in fetch_all_services()
            if service.get("verificationStatus") in REVIEWABLE_STATUSES
            and service.get("tosUrls")
        ]
    else:
        services = fetch_services_needing_scan(limit=10_000)

    if not services:
        logger.info("No service needs a scan")
        return 0

    logger.info(f"Scanning {len(services)} services")
    created = 0
    with DeepScanTask(only_when_actionable=True) as task:  # type: ignore
        for service in services:
            service_id = int(service["id"])
            try:
                if task.run(service_id):  # type: ignore
                    created += 1
            except Exception as e:
                logger.error(f"Deep scan failed for service {service_id}: {e}")

    logger.info(f"Scanned {len(services)} services, {created} suggestions created")
    return 0


def run_deep_scan_task(
    service_id: Optional[int] = None,
    scan_all: bool = False,
    force: bool = False,
    description_only: bool = False,
    close_pool: bool = True,
) -> int:
    """Run the deep scan task.

    With service_id: scan that single service once, ignoring the queue.
    With scan_all: walk the catalogue rather than the queue, taking the services
    whose legal documents have moved since a scan last read them, or every
    reviewable service when force is set.
    Without either: drain the ServiceScanJob queue, claiming one job at a time.
    The worker-mode scheduler ticks this on a short cron so admin clicks turn
    into scans within a minute or so.
    """
    logger.info("Starting deep scan task")

    try:
        if scan_all:
            return _scan_every_service(force=force)

        if service_id is not None:
            with DeepScanTask() as task:  # type: ignore
                suggestion_id = (
                    task.run_description(service_id)  # type: ignore
                    if description_only
                    else task.run(service_id)  # type: ignore
                )
                if suggestion_id:
                    logger.info(
                        f"Deep scan completed for service {service_id}, "
                        f"suggestion #{suggestion_id} created"
                    )
                else:
                    logger.warning(
                        f"Deep scan produced no suggestion for service {service_id}"
                    )
            return 0

        processed = 0
        with DeepScanTask() as task:  # type: ignore
            while True:
                job = claim_next_scan_job()
                if job is None:
                    break

                job_id = int(job["id"])
                job_service_id = int(job["serviceId"])
                job_kind = str(job["kind"])
                logger.info(
                    f"Claimed {job_kind} job {job_id} for service {job_service_id}"
                )

                try:
                    if job_kind == "DESCRIPTION":
                        suggestion_id = task.run_description(job_service_id)  # type: ignore
                    else:
                        suggestion_id = task.run(job_service_id)  # type: ignore
                    error_msg: Optional[str] = None
                    if suggestion_id is None and job_kind != "DESCRIPTION":
                        error_msg = (
                            "Deep scan produced no suggestion (empty corpus, "
                            "filtered pages, or LLM rejection)"
                        )
                    mark_scan_job_done(job_id, error=error_msg)
                except Exception as e:
                    logger.exception(
                        f"Deep scan job {job_id} failed for service {job_service_id}: {e}"
                    )
                    mark_scan_job_done(job_id, error=str(e))
                processed += 1

        logger.info(f"Deep scan task drained {processed} job(s)")
        return 0
    finally:
        if close_pool:
            close_db_pool()


def run_inactive_users_task(close_pool: bool = True) -> int:
    """
    Run the inactive users task.

    Returns:
        Exit code.
    """
    logger.info("Starting inactive users task")

    try:
        # Initialize task and use as context manager
        with InactiveUsersTask() as task:  # type: ignore
            result = task.run()  # type: ignore
            logger.info(f"Inactive users task completed. Results: {result}")

        return 0
    except Exception as e:
        logger.exception(f"Error running inactive users task: {e}")
        return 1
    finally:
        if close_pool:
            # Ensure connection pool is closed even if an error occurs
            close_db_pool()


def run_contact_cleanup_task(close_pool: bool = True) -> int:
    """
    Run the contact cleanup task.

    Returns:
        Exit code.
    """
    logger.info("Starting contact cleanup task")

    try:
        with ContactCleanupTask() as task:  # type: ignore
            result = task.run()  # type: ignore
            logger.info(f"Contact cleanup task completed. Results: {result}")

        return 0
    except Exception as e:
        logger.exception(f"Error running contact cleanup task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def run_suggestion_cleanup_task(close_pool: bool = True, dry_run: bool = False) -> int:
    logger.info("Starting suggestion cleanup task%s", " (dry run)" if dry_run else "")
    try:
        with SuggestionCleanupTask(dry_run=dry_run) as task:  # type: ignore
            task.run()  # type: ignore
        return 0
    except Exception as e:
        logger.exception(f"Error running suggestion cleanup task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def run_affiliation_dns_task(close_pool: bool = True) -> int:
    logger.info("Starting affiliation DNS task")
    try:
        with AffiliationDnsTask() as task:  # type: ignore
            task.run()  # type: ignore
        return 0
    except Exception as e:
        logger.exception(f"Error running affiliation DNS task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def run_site_monitor_task(close_pool: bool = True) -> int:
    logger.info("Starting site monitor task")
    try:
        with SiteMonitorTask() as task:  # type: ignore
            task.run()  # type: ignore
        return 0
    except Exception as e:
        logger.exception(f"Error running site monitor task: {e}")
        return 1
    finally:
        if close_pool:
            close_db_pool()


def run_worker_mode() -> int:
    """
    Run in worker mode, scheduling tasks to run periodically.

    Returns:
        Exit code.
    """
    logger.info("Starting worker mode")

    # Get task schedules from config
    task_schedules = config.task_schedules
    enabled_task_schedules, disabled_task_names = group_task_schedules(task_schedules)
    logger.info(
        "Found %s enabled cron schedule%s from environment variables: %s",
        len(enabled_task_schedules),
        "s" if len(enabled_task_schedules) != 1 else "",
        ", ".join(enabled_task_schedules.keys())
        if enabled_task_schedules
        else "<none>",
    )
    if disabled_task_names:
        logger.info("Disabled cron task schedules: %s", ", ".join(disabled_task_names))

    task_callables: dict[str, Any] = {
        "comment_moderation": partial(run_moderation_task, close_pool=False),
        "force_triggers": partial(run_force_triggers_task, close_pool=False),
        "inactive_users": partial(run_inactive_users_task, close_pool=False),
        "contact_cleanup": partial(run_contact_cleanup_task, close_pool=False),
        "suggestion_cleanup": partial(run_suggestion_cleanup_task, close_pool=False),
        "affiliation_dns": partial(run_affiliation_dns_task, close_pool=False),
        "site_monitor": partial(run_site_monitor_task, close_pool=False),
        "service_score_recalc": partial(
            run_service_score_recalc_task, close_pool=False
        ),
        "service_score_recalc_all": partial(
            run_service_score_recalc_all_task, close_pool=False
        ),
        "deep_scan": partial(run_deep_scan_task, close_pool=False),
        "legal_recheck": partial(run_legal_recheck_task, close_pool=False),
        "scan_sweep": partial(
            run_scan_sweep_task,
            limit=int(os.environ.get("SCAN_SWEEP_LIMIT", "5")),
            close_pool=False,
        ),
    }
    scheduler = TaskScheduler()

    for task_name, schedule in enabled_task_schedules.items():
        task_callable = task_callables.get(task_name)
        if task_callable is None:
            logger.warning("Ignoring unknown cron task schedule: %s", task_name)
            continue
        scheduler.register_task(
            task_name,
            schedule,
            task_callable,
            instantiate=should_use_scheduler_task_instance(task_name),
        )

    # Start the scheduler if tasks were registered
    if scheduler.tasks:
        exit_code = 0
        try:
            scheduler.start()
            logger.info("Worker started, press Ctrl+C to stop")

            # Keep the main thread alive
            while scheduler.is_running():
                time.sleep(1)
        except KeyboardInterrupt:
            logger.info("Keyboard interrupt received, shutting down...")
        except Exception as e:
            logger.exception(f"Error in worker mode: {e}")
            exit_code = 1
        finally:
            scheduler.stop()
        return exit_code
    else:
        logger.error("No valid tasks registered")
        return 1


def main() -> int:
    """
    Main entry point.

    Returns:
        Exit code.
    """
    args = parse_args(sys.argv[1:])

    try:
        # If worker mode is specified, run the scheduler
        if args.worker:
            return run_worker_mode()

        # Otherwise, run the specified task once
        elif args.task == "classify-experiences":
            from pyworker.tasks.experience_classification import classify_experiences

            return classify_experiences(args.limit, args.after_id)
        elif args.task == "moderation":
            return run_moderation_task(args.service_id)
        elif args.task == "force-triggers":
            return run_force_triggers_task()
        elif args.task == "service-score-recalc":
            return run_service_score_recalc_task(
                args.service_id, getattr(args, "all", False)
            )
        elif args.task == "service-score-recalc-all":
            return run_service_score_recalc_all_task()
        elif args.task == "inactive-users":
            return run_inactive_users_task()
        elif args.task == "contact-cleanup":
            return run_contact_cleanup_task()
        elif args.task == "suggestion-cleanup":
            return run_suggestion_cleanup_task(dry_run=args.dry_run)
        elif args.task == "affiliation-dns":
            return run_affiliation_dns_task()
        elif args.task == "site-monitor":
            return run_site_monitor_task()
        elif args.task == "legal-recheck":
            return run_legal_recheck_task()
        elif args.task == "scan-sweep":
            return run_scan_sweep_task(args.limit)
        elif args.task == "deep-scan":
            if args.description and args.service_id is None:
                logger.error("--description reviews one service: pass --service-id")
                return 1
            return run_deep_scan_task(
                args.service_id,
                scan_all=args.all,
                force=args.force,
                description_only=args.description,
            )
        elif args.task:
            logger.error(f"Unknown task: {args.task}")
            return 1
        else:
            logger.error(
                "No task specified. Use --worker for scheduled execution or specify a task to run once."
            )
            return 1
    except Exception as e:
        logger.exception(f"Error running task: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
