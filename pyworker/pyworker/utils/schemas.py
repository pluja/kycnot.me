from dataclasses import dataclass
from typing import Any, Callable


@dataclass
class PromptSchema:
    ts_type: str
    validate: Callable[[dict[str, Any]], None]


# Mirrors the topic union in DEEP_SCAN.ts_type and the TosReview type in the web app.
HIGHLIGHT_TOPICS = frozenset(
    {
        "custody",
        "dataSharing",
        "disputes",
        "fundBlocking",
        "jurisdiction",
        "logging",
        "other",
        "refunds",
        "verification",
    }
)

# The prompt asks for 6 and allows 8 when needed. A reply past 8 is asked for
# again rather than trimmed, because choosing what to drop is the model's call.
MAX_HIGHLIGHTS = 8


def _validate_highlights(highlights: list[Any]) -> None:
    for i, h in enumerate(highlights):
        if not isinstance(h, dict):
            raise ValueError(f"highlights[{i}] must be a dict")
        for field in ("title", "content", "rating"):
            if field not in h:
                raise ValueError(f"highlights[{i}] missing field: {field}")
        if h["rating"] not in ("negative", "neutral", "positive"):
            raise ValueError(
                f"highlights[{i}].rating must be negative|neutral|positive, got {h['rating']!r}"
            )
        # A model that omits topic, evidence or sourceUrl costs that highlight
        # its extra detail; rejecting here would cost the service its review.
        if "topic" in h and h["topic"] not in HIGHLIGHT_TOPICS:
            raise ValueError(
                f"highlights[{i}].topic must be one of {sorted(HIGHLIGHT_TOPICS)}, got {h['topic']!r}"
            )
        for field in ("evidence", "sourceUrl"):
            if field in h and not isinstance(h[field], str):
                raise ValueError(f"highlights[{i}].{field} must be a string")


def _validate_tos_check(data: dict[str, Any]) -> None:
    if "isComplete" not in data:
        raise ValueError("Missing required field: isComplete")
    if not isinstance(data["isComplete"], bool):
        raise ValueError(f"isComplete must be a bool, got {type(data['isComplete'])}")


def _validate_deep_scan(data: dict[str, Any]) -> None:
    required = {
        "kycLevel",
        "summary",
        "complexity",
        "highlights",
        "kycPolicyNotesMd",
        "listingChecks",
        "kycLevelRationale",
        "attributesToAdd",
        "attributesToRemove",
        "warnings",
    }
    missing = required - data.keys()
    if missing:
        raise ValueError(f"Missing required fields: {missing}")

    kyc = data["kycLevel"]
    if not isinstance(kyc, int) or kyc not in range(5):
        raise ValueError(f"kycLevel must be an int in 0-4, got {kyc!r}")

    if not isinstance(data["summary"], str):
        raise ValueError("summary must be a string")

    if data["complexity"] not in ("low", "medium", "high"):
        raise ValueError(
            f"complexity must be low|medium|high, got {data['complexity']!r}"
        )

    if not isinstance(data["highlights"], list):
        raise ValueError("highlights must be a list")
    if len(data["highlights"]) > MAX_HIGHLIGHTS:
        raise ValueError(
            f"highlights must be at most {MAX_HIGHLIGHTS}, got {len(data['highlights'])}"
        )

    _validate_highlights(data["highlights"])

    for str_field in ("kycPolicyNotesMd", "kycLevelRationale"):
        if not isinstance(data[str_field], str):
            raise ValueError(f"{str_field} must be a string")

    for list_field in ("attributesToAdd", "attributesToRemove"):
        if not isinstance(data[list_field], list):
            raise ValueError(f"{list_field} must be a list")
        for i, a in enumerate(data[list_field]):
            if not isinstance(a, dict):
                raise ValueError(f"{list_field}[{i}] must be a dict")
            if not isinstance(a.get("attributeId"), int):
                raise ValueError(f"{list_field}[{i}].attributeId must be an int")
            if not isinstance(a.get("rationale"), str):
                raise ValueError(f"{list_field}[{i}].rationale must be a string")
            # quote and sourceUrl are not required here. A proposal without a
            # usable quote is dropped downstream by the grounding check, and
            # raising would throw away the whole scan over one missing string.

    if not isinstance(data["listingChecks"], list):
        raise ValueError("listingChecks must be a list")
    for i, c in enumerate(data["listingChecks"]):
        if not isinstance(c, dict):
            raise ValueError(f"listingChecks[{i}] must be a dict")
        for field in ("field", "current", "found", "quote", "sourceUrl"):
            if not isinstance(c.get(field), str):
                raise ValueError(f"listingChecks[{i}].{field} must be a string")

    if not isinstance(data["warnings"], list):
        raise ValueError("warnings must be a list")
    for i, w in enumerate(data["warnings"]):
        if not isinstance(w, dict):
            raise ValueError(f"warnings[{i}] must be a dict")
        for field in ("title", "content", "severity"):
            if field not in w:
                raise ValueError(f"warnings[{i}] missing field: {field}")
        if w["severity"] not in ("info", "warning", "alert"):
            raise ValueError(
                f"warnings[{i}].severity must be info|warning|alert, got {w['severity']!r}"
            )


# COMMENT_RULES is the part of the CommentRule enum (web/prisma/schema.prisma) the AI may use. The rest need a person:
# author's request, promotion, invalid proof, handled reports and the hold-only reasons.
COMMENT_RULES = frozenset(
    {
        "SPAM",
        "SCAM_CONTACT",
        "HARASSMENT",
        "SLUR",
        "PRIVATE_INFO",
        "NOT_GENUINE",
        "DUPLICATE",
        "NO_LONGER_APPLIES",
        "OFF_TOPIC",
        "NOT_ENOUGH_DETAIL",
        "OTHER",
    }
)


def _validate_comment_moderation(data: dict[str, Any]) -> None:
    required = {
        "recommendedAction",
        "reasoning",
        "commentQuality",
        "isSpam",
        "isBrigade",
        "brigadeConfidence",
    }
    missing = required - data.keys()
    if missing:
        raise ValueError(f"Missing required fields: {missing}")

    if data.get("experienceSentiment") not in (None, "POSITIVE", "NEUTRAL", "NEGATIVE"):
        raise ValueError("Invalid experience sentiment")
    if data.get("postKind") not in (None, "EXPERIENCE", "DISCUSSION", "UNCLASSIFIED"):
        raise ValueError("Invalid post kind")

    if data["recommendedAction"] not in ("approve", "reject", "human_review"):
        raise ValueError(
            f"recommendedAction must be approve|reject|human_review, got {data['recommendedAction']!r}"
        )

    if not isinstance(data.get("rejectionConfident", False), bool):
        raise ValueError("rejectionConfident must be a bool")
    if data.get("rejectionRule") not in (None, *COMMENT_RULES):
        raise ValueError(f"Invalid rejectionRule {data['rejectionRule']!r}")

    if not isinstance(data.get("looksGenerated", False), bool):
        raise ValueError("looksGenerated must be a bool")

    for bool_field in ("isSpam", "isBrigade"):
        if not isinstance(data[bool_field], bool):
            raise ValueError(
                f"{bool_field} must be a bool, got {type(data[bool_field])}"
            )

    if not isinstance(data["reasoning"], str):
        raise ValueError("reasoning must be a string")

    quality = data["commentQuality"]
    if not isinstance(quality, int) or quality not in range(11):
        raise ValueError(f"commentQuality must be an int in 0-10, got {quality!r}")

    confidence = data["brigadeConfidence"]
    if not isinstance(confidence, int) or confidence not in range(6):
        raise ValueError(f"brigadeConfidence must be an int in 0-5, got {confidence!r}")

    if data["isSpam"] and data["recommendedAction"] == "approve":
        raise ValueError("isSpam cannot be true when recommendedAction is approve")
    if data["isBrigade"] and confidence == 0:
        raise ValueError("isBrigade cannot be true when brigadeConfidence is 0")


TOS_CHECK = PromptSchema(
    ts_type='{ "isComplete": true } | { "isComplete": false }',
    validate=_validate_tos_check,
)


def _validate_legal_change_summary(data: dict[str, Any]) -> None:
    if "summary" not in data:
        raise ValueError("Missing required field: summary")
    if not isinstance(data["summary"], str) or not data["summary"].strip():
        raise ValueError("summary must be a non-empty string")


LEGAL_CHANGE_SUMMARY = PromptSchema(
    ts_type="""type LegalChangeSummary = {
    /** Less than 240 characters. Plain English description of what the edit changes for the reader. */
    summary: MarkdownString
}""",
    validate=_validate_legal_change_summary,
)


def _validate_description(data: dict[str, Any]) -> None:
    if data.get("verdict") not in ("keep", "rewrite"):
        raise ValueError(f"verdict must be keep|rewrite, got {data.get('verdict')!r}")
    if not isinstance(data.get("description"), str):
        raise ValueError("description must be a string")
    reasons = data.get("reasons")
    if not isinstance(reasons, list) or not all(isinstance(r, str) for r in reasons):
        raise ValueError("reasons must be a list of strings")
    # A front page can steer the model into dumping paragraphs here; the review
    # card has room for a few short phrases.
    if len(reasons) > 8 or any(len(r) > 200 for r in reasons):
        raise ValueError("reasons must be at most 8 entries of at most 200 characters")


DESCRIPTION = PromptSchema(
    ts_type="""type Description = {
    verdict: 'keep' | 'rewrite'
    /** The description to show. With keep, the current one unchanged. */
    description: string
    /** Each rule the current text breaks, or the mismatch with the front page. Empty with keep. */
    reasons: string[]
}""",
    validate=_validate_description,
)


DEEP_SCAN = PromptSchema(
    ts_type="""type DeepScan = {
    /** 0=Guaranteed no KYC, 1=No KYC mention, 2=Rare KYC, 3=Shotgun KYC, 4=Mandatory KYC */
    kycLevel: 0 | 1 | 2 | 3 | 4
    /** Two sentences, at most 200 characters. What the terms mean for someone using the service. */
    summary: MarkdownString
    complexity: 'high' | 'low' | 'medium'
    highlights: {
        /** Very short title, max 2-3 words */
        title: string
        /** Less than 200 characters. */
        content: MarkdownString
        rating: 'negative' | 'neutral' | 'positive'
        topic: 'custody' | 'dataSharing' | 'disputes' | 'fundBlocking' | 'jurisdiction' | 'logging' | 'other' | 'refunds' | 'verification'
        /** The clause this rests on, copied verbatim from the corpus. */
        evidence: string
        /** The page the quoted clause came from. */
        sourceUrl: string
    }[]
    /** Fields where the platform's record disagrees with the documents. */
    listingChecks: {
        field: string
        /** What the platform currently records. */
        current: string
        /** The value to store, exactly as the field holds it: a company name or a country. Never a sentence. */
        found: string
        /** The clause showing it, copied verbatim from the corpus. */
        quote: string
        sourceUrl: string
    }[]
    /** Two short plain sentences on identity checks, 35 words at most, bold on the scan words only. Empty only when the corpus is unusable. */
    kycPolicyNotesMd: MarkdownString
    /** One short paragraph explaining why kycLevel was chosen. */
    kycLevelRationale: string
    /** Attributes to add. attributeId must come from the provided catalog. */
    attributesToAdd: {
        attributeId: number
        /** Why the attribute applies to this service, evidence-grounded. */
        rationale: string
        /** The clause it rests on, copied verbatim from the corpus. */
        quote: string
        sourceUrl: string
    }[]
    /** Attributes the service currently has that no longer apply per the corpus. */
    attributesToRemove: {
        attributeId: number
        rationale: string
        /** The contradicting clause, copied verbatim from the corpus. */
        quote: string
        sourceUrl: string
    }[]
    /** Notes for the moderator reviewing this scan, never shown to readers. Usually empty. */
    warnings: {
        title: string
        content: MarkdownString
        severity: 'info' | 'warning' | 'alert'
    }[]
}""",
    validate=_validate_deep_scan,
)

COMMENT_MOD = PromptSchema(
    ts_type="""type CommentModeration = {
  experienceSentiment: "POSITIVE" | "NEUTRAL" | "NEGATIVE" | null;
  postKind: "EXPERIENCE" | "DISCUSSION" | "UNCLASSIFIED";
  /** Top-level decision. Server may downgrade approve -> human_review when hard gates apply (strict mode, unproven claims of harm, reused or off-format order IDs, new-account waves, generated text, spam, high-confidence brigade). Reject and human_review are always honored. */
  recommendedAction: 'approve' | 'reject' | 'human_review';
  /** 1-3 sentences, internal-only. Cite the specific signals you used. */
  reasoning: string;
  /** 0=worthless, 10=excellent. */
  commentQuality: 0|1|2|3|4|5|6|7|8|9|10;
  /** True only when the comment is spam outright. Cannot coexist with recommendedAction=approve. */
  isSpam: boolean;
  /** True when cluster signals indicate coordinated activity. */
  isBrigade: boolean;
  /** 0=no signal, 5=certain. Must be > 0 when isBrigade=true. */
  brigadeConfidence: 0|1|2|3|4|5;
  /** True when the text reads as machine-generated or follows a template seen in other posts, positive or negative. */
  looksGenerated: boolean;
  /** True only when the post plainly breaks rejectionRule and no innocent reading fits. */
  rejectionConfident: boolean;
  /** The rule the post breaks when recommendedAction is reject, otherwise null. */
  rejectionRule: 'SPAM' | 'SCAM_CONTACT' | 'HARASSMENT' | 'SLUR' | 'PRIVATE_INFO' | 'NOT_GENUINE' | 'DUPLICATE' | 'NO_LONGER_APPLIES' | 'OFF_TOPIC' | 'NOT_ENOUGH_DETAIL' | 'OTHER' | null;
}""",
    validate=_validate_comment_moderation,
)
