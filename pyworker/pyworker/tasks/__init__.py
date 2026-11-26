"""Task modules for the pyworker package."""

from .affiliation_dns import AffiliationDnsTask
from .base import Task
from .comment_moderation import CommentModerationTask
from .contact_cleanup import ContactCleanupTask
from .deep_scan import DeepScanTask
from .force_triggers import ForceTriggersTask
from .inactive_users import InactiveUsersTask
from .service_score_recalc import ServiceScoreRecalculationTask
from .site_monitor import SiteMonitorTask
from .suggestion_cleanup import SuggestionCleanupTask

__all__ = [
    "Task",
    "AffiliationDnsTask",
    "CommentModerationTask",
    "ContactCleanupTask",
    "DeepScanTask",
    "ForceTriggersTask",
    "InactiveUsersTask",
    "ServiceScoreRecalculationTask",
    "SiteMonitorTask",
    "SuggestionCleanupTask",
]
