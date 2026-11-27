"""Deep scan task: produces a structured ServiceSuggestion with proposed edits.

Triggered from the admin queue, the nightly sweep, or the CLI, and authored by
the bot user. It is the only path that reads a service's terms: it crawls the
legal
corpus once and asks the LLM for a single combined output covering ToS
highlights, an inferred KYC level, KYC policy notes, attribute add/remove
proposals, and freeform warnings. The result lands on
ServiceSuggestion.proposedEdits for admin review. Public Service.tosReview is
only updated later when an admin applies the proposal.
"""

import re
from typing import Any, Dict, List, Optional

from pyworker.database import (
    mark_service_scan_attempted,
    LISTING_CHECK_FIELDS,
    DeepScanResultType,
    fetch_attribute_catalog,
    fetch_scan_declines,
    fetch_service_listing_record,
    mark_service_scanned,
    fetch_service_attributes,
    fetch_service_for_deep_scan,
    save_deep_scan_proposed_edits,
)
from pyworker.tasks.base import Task
from pyworker.utils.ai import (
    prompt_check_tos_review,
    prompt_deep_scan,
    prompt_description,
)
from pyworker.utils.legal_changes import (
    record_document_changes,
    tracked_document_urls,
)
from pyworker.utils.legal_crawl import document_key, fetch_legal_corpus
from pyworker.utils.legal_text import is_grounded
from pyworker.utils.listing_values import storable_value, values_disagree
from pyworker.utils.description_rules import check_description
from pyworker.utils.homepage import fetch_homepage, homepage_hash
from pyworker.utils.scan_fingerprint import scan_fingerprint


# A scan is only run against a listing the team has vetted. A
# community-contributed one is not shown a review in the UI, so scanning it
# spends model budget on a listing nobody has checked. Those are done on
# request, one service at a time.
REVIEWABLE_STATUSES = ("VERIFICATION_SUCCESS", "APPROVED")

# A quote long enough to be a whole page is not a quote. Grounding only proves
# the text is somewhere in the corpus, so without a ceiling a model could
# "quote" the entire terms and pass.
MAX_EVIDENCE_CHARS = 600
# Two sentences with a few bold spans; the prompt asks for 35 words. Notes past this are dropped, not trimmed.
MAX_KYC_NOTES_CHARS = 320
# Block markers only count at a line start, so "over 18. They" and "> 5 BTC"
# inside a sentence stay prose. Links and images are structure anywhere.
KYC_NOTES_BLOCK_MARKER = re.compile(r"^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|>\s)", re.MULTILINE)
KYC_NOTES_INLINE_MARKUP = re.compile(r"\]\(|!\[")


def _format_attribute_catalog(catalog: List[Dict[str, Any]]) -> str:
    """Render the attribute catalog as compact markdown the LLM can scan."""
    by_category: Dict[str, List[Dict[str, Any]]] = {}
    for attribute in catalog:
        by_category.setdefault(attribute["category"], []).append(attribute)

    lines: List[str] = []
    for category in sorted(by_category):
        lines.append(f"### {category}")
        for attribute in by_category[category]:
            description = (attribute.get("description") or "").strip()
            description_part = f" - {description}" if description else ""
            lines.append(
                f'- id={attribute["id"]} type={attribute["type"]} title="{attribute["title"]}"'
                f"{description_part}"
            )
        lines.append("")
    return "\n".join(lines).strip()


def _review_differs(
    proposed: Dict[str, Any], published: Optional[Dict[str, Any]]
) -> bool:
    """Whether the scan reads the terms differently from what the site shows.

    Compared on what a reader sees, so a corpus that moved without changing what
    the terms mean does not queue a decision. A service with no review yet has
    one to make.
    """
    if not published:
        return True

    def shown(review: Dict[str, Any]) -> Any:
        return (
            review.get("summary"),
            review.get("complexity"),
            [
                (h.get("title"), h.get("content"), h.get("rating"), h.get("evidence"))
                for h in review.get("highlights") or []
            ],
        )

    return shown(proposed) != shown(published)


def _has_actionable_items(
    proposed_edits: Dict[str, Any],
    kyc_level_changed: bool,
    review_changed: bool,
    kyc_notes_changed: bool = False,
) -> bool:
    """Whether a scan found anything a reviewer has to decide.

    A refreshed review of unchanged terms is not a decision. Without this the
    nightly pass would queue a suggestion for every service it looked at.

    A review that now reads differently is a decision, though: it is the summary
    and the clauses the service page shows, and nothing else updates them.
    """
    attributes = proposed_edits["attributes"]
    return bool(
        kyc_level_changed
        or review_changed
        or kyc_notes_changed
        or attributes["add"]
        or attributes["remove"]
        or proposed_edits["listingChecks"]
    )


class DeepScanTask(Task):
    """Deep scan of a service's legal corpus, from the admin button or the cron."""

    def __init__(self, only_when_actionable: bool = False):
        super().__init__("deep_scan")
        # An admin who pressed the button wants to see the result either way.
        # The nightly pass must stay silent unless it found something to decide,
        # or it fills the review queue with services nobody needs to look at.
        self.only_when_actionable = only_when_actionable

    def run(self, service_id: int) -> Optional[int]:
        """Run a deep scan for the given service.

        Returns the new ServiceSuggestion id, or None if nothing was produced.
        """
        try:
            suggestion_id, read_the_documents = self._run(service_id)
        finally:
            # Recorded however this ended, including a crash. The sweep takes
            # the least recently tried first, so a service that fails every
            # night waits its turn rather than sorting to the head of every
            # later sweep and being paid for again each time.
            mark_service_scan_attempted(service_id)

        # Only a scan that got as far as an answer counts as having looked. A
        # crawl that came back empty has learned nothing, and saying otherwise
        # would leave the service unscanned until its documents happened to
        # change. Finding nothing worth proposing is an answer.
        if read_the_documents:
            mark_service_scanned(service_id)
        return suggestion_id

    def run_description(self, service_id: int) -> Optional[int]:
        """Propose a description alone, from the front page, as a suggestion.

        No terms are read, so this covers listings without any, and it costs
        one crawl and one model call. The front page stands in for the corpus
        as the decline key, since it is the only input the proposal has.
        """
        service = fetch_service_for_deep_scan(service_id)
        if service is None:
            self.logger.error(f"Service {service_id} not found, skipping description")
            return None
        warnings: List[Dict[str, Any]] = []
        description = self._propose_description(service, warnings)
        if description is None:
            self.logger.info(f"Description of {service['name']} stands, no suggestion")
            return None
        page_hash = description["sourceHash"]
        fingerprint = scan_fingerprint(service_id, "description", page_hash)
        if fingerprint in fetch_scan_declines(service_id):
            self.logger.info("Description rewrite already declined for this front page")
            return None
        proposed_edits = {
            "contentHash": page_hash,
            "description": {
                "fingerprint": fingerprint,
                "text": description["text"],
                "reasons": description["reasons"],
                "sourceHash": page_hash,
            },
            "warnings": warnings,
        }
        notes = "\n".join(
            [
                "AI-Generated Description Review: Requires human review",
                "",
                f"Current: {service.get('description') or '(empty)'}",
                f"Proposed: {description['text']}",
            ]
        )
        return save_deep_scan_proposed_edits(
            service_id=service_id, proposed_edits=proposed_edits, summary_notes=notes
        )

    def _run(self, service_id: int) -> tuple[Optional[int], bool]:
        """The scan itself, and whether it read the documents through to an answer."""
        service = fetch_service_for_deep_scan(service_id)
        if service is None:
            self.logger.error(f"Service {service_id} not found, skipping deep scan")
            return None, False

        service_name = service["name"]
        tos_urls: List[str] = list(service.get("tosUrls") or [])

        if not tos_urls:
            self.logger.warning(
                f"Service {service_name} (ID: {service_id}) has no tosUrls, skipping deep scan"
            )
            return None, False

        self.logger.info(
            f"Deep-scanning service: {service_name} (ID: {service_id}); seeds={tos_urls}"
        )

        corpus = fetch_legal_corpus(
            tos_urls, known_urls=tracked_document_urls(service_id)
        )
        # Ahead of the early return below: a scan whose review stage finds
        # nothing usable has still learned which pages a service publishes.
        record_document_changes(service_id, corpus, service_name)

        combined, fetched_urls, corpus_hash = (
            corpus.combined,
            corpus.urls,
            corpus.corpus_hash,
        )
        if not combined:
            self.logger.warning(f"Empty legal corpus for seeds: {tos_urls}")
            return None, False

        self.logger.info(
            f"Corpus assembled: {len(fetched_urls)} pages, {len(combined)} chars, "
            f"hash={corpus_hash[:12]}"
        )

        filtered_corpus = self._filter_complete_pages(combined)
        if not filtered_corpus:
            # An answer, not a failure: the pages were read and judged
            # unusable, and they will read the same until they change.
            self.logger.warning("All corpus pages flagged incomplete")
            return None, True

        catalog = fetch_attribute_catalog()
        current_attributes = fetch_service_attributes(service_id)
        current_attribute_ids = [int(a["id"]) for a in current_attributes]
        listing_record = fetch_service_listing_record(service_id)
        current_kyc_level = service.get("kycLevel")
        current_kyc_notes = service.get("kycPolicyMd") or ""

        result: DeepScanResultType = prompt_deep_scan(
            content=filtered_corpus,
            service_name=service_name,
            attribute_catalog_md=_format_attribute_catalog(catalog),
            current_attribute_ids=current_attribute_ids,
            listing_record=listing_record,
            current_kyc_notes=current_kyc_notes,
        )

        self.keep_supported_highlights(result, corpus)

        # The description is a separate call; losing it must not throw away the paid-for scan above.
        try:
            description = self._propose_description(service, result["warnings"])
        except Exception:
            self.logger.exception(
                "Description proposal failed for service %s", service_id
            )
            description = None

        proposed_edits = self._build_proposed_edits(
            result=result,
            corpus_hash=corpus_hash,
            current_attribute_ids=current_attribute_ids,
            catalog_ids={int(a["id"]) for a in catalog},
            service_id=service_id,
            listing_record=listing_record,
            declined=fetch_scan_declines(service_id),
            current_kyc_level=current_kyc_level,
            current_kyc_notes=current_kyc_notes,
            corpus=filtered_corpus,
            crawled_keys={page.url_key for page in corpus.pages},
            description=description,
        )

        # A level a reviewer already turned down is not something to decide again.
        kyc_level_changed = bool(proposed_edits["kycPolicy"]["levelFingerprint"])
        kyc_notes_changed = bool(proposed_edits["kycPolicy"]["notesFingerprint"])
        description_changed = bool(proposed_edits["description"]["fingerprint"])
        review_changed = _review_differs(
            proposed_edits["tosReview"], service.get("tosReview")
        )
        if self.only_when_actionable and not _has_actionable_items(
            proposed_edits,
            kyc_level_changed,
            review_changed,
            kyc_notes_changed or description_changed,
        ):
            self.logger.info(
                f"Nothing to propose for service {service_id}, no suggestion created"
            )
            return None, True

        summary_notes = self._build_summary_notes(result, service["kycLevel"])
        return (
            save_deep_scan_proposed_edits(
                service_id=service_id,
                proposed_edits=proposed_edits,
                summary_notes=summary_notes,
            ),
            True,
        )

    def keep_supported_highlights(self, review: Dict[str, Any], corpus) -> None:
        """Drop every highlight the crawled pages do not back up.

        A highlight is a claim about the service, and the quote is what a reader
        is invited to check it against. Keeping the claim after finding its
        quote invented is the worst of both: an assertion nobody can check, made
        by a model we have just caught making one up. A reviewer approving the
        proposal publishes these, so they are held to the same bar here as
        anywhere else.

        The address is taken from the page the quote was found in rather than
        from the model, so a clause cannot be attributed to the wrong document.
        """
        highlights = review.get("highlights")
        if not highlights:
            return

        kept = []
        for highlight in highlights:
            evidence = highlight.get("evidence") or ""
            if not evidence:
                self.logger.warning(
                    f"Dropping highlight with no quote: {highlight.get('title')!r}"
                )
                continue
            if len(evidence) > MAX_EVIDENCE_CHARS:
                self.logger.warning(
                    f"Dropping highlight quoting {len(evidence)} chars: {highlight.get('title')!r}"
                )
                continue

            source = next(
                (page for page in corpus.pages if is_grounded(evidence, page.markdown)),
                None,
            )
            if source is None:
                self.logger.warning(
                    f"Dropping highlight whose quote is in no crawled page: {evidence[:80]!r}"
                )
                continue

            highlight["sourceUrl"] = source.url
            kept.append(highlight)

        review["highlights"] = kept

    def _filter_complete_pages(self, combined: str) -> str:
        """Drop pages flagged incomplete by the fast model before the expensive call."""
        filtered: List[str] = []
        for section in combined.split("===== PAGE: "):
            if not section.strip():
                continue
            section = "===== PAGE: " + section
            try:
                check = prompt_check_tos_review(section)
            except Exception as exc:
                self.logger.warning(
                    f"Completeness check failed: {exc}; keeping section"
                )
                filtered.append(section)
                continue
            if check and check.get("isComplete"):
                filtered.append(section)
            else:
                self.logger.info("Dropping incomplete page from corpus")
        return "\n\n".join(filtered)

    def _build_proposed_edits(
        self,
        result: DeepScanResultType,
        corpus_hash: str,
        current_attribute_ids: List[int],
        catalog_ids: set[int],
        corpus: str,
        service_id: int,
        listing_record: Dict[str, str],
        declined: set,
        current_kyc_level: Optional[int],
        crawled_keys: set,
        current_kyc_notes: str = "",
        description: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Sanitize the LLM output and shape it into the proposedEdits payload.

        Drops any attribute proposal whose id is not in the catalog or that
        contradicts the current state (e.g. proposing to add an already-assigned
        attribute, or to remove one that is not assigned). The model is asked
        not to do this in the prompt, but we trust nothing.
        """
        current_set = set(current_attribute_ids)

        def keep_add(item: Dict[str, Any]) -> bool:
            attribute_id = item.get("attributeId")
            return (
                isinstance(attribute_id, int)
                and attribute_id in catalog_ids
                and attribute_id not in current_set
                and is_grounded(str(item.get("quote", "")), corpus)
            )

        def keep_remove(item: Dict[str, Any]) -> bool:
            attribute_id = item.get("attributeId")
            return (
                isinstance(attribute_id, int)
                and attribute_id in catalog_ids
                and attribute_id in current_set
                and is_grounded(str(item.get("quote", "")), corpus)
            )

        attributes_add = [a for a in result["attributesToAdd"] if keep_add(dict(a))]
        attributes_remove = [
            a for a in result["attributesToRemove"] if keep_remove(dict(a))
        ]

        # One proposal per field: two disagreeing about the same column would
        # leave which value gets written to the order they happen to arrive in.
        listing_checks = []
        for check in result["listingChecks"]:
            field = str(check.get("field", ""))
            if field not in LISTING_CHECK_FIELDS:
                continue
            if any(seen["field"] == field for seen in listing_checks):
                self.logger.warning(f"Second proposal for {field}, keeping the first")
                continue
            if not is_grounded(str(check.get("quote", "")), corpus):
                continue

            found = storable_value(field, str(check.get("found", "")))
            if found is None:
                self.logger.warning(
                    f"Cannot store {check.get('found')!r} as {field}, dropping it"
                )
                continue
            if not values_disagree(field, str(listing_record.get(field, "")), found):
                continue

            listing_checks.append({**check, "found": found})

        kyc_notes = self._usable_kyc_notes(
            result["kycPolicyNotesMd"], result["warnings"]
        )
        proposals = self._fingerprint_proposals(
            service_id=service_id,
            attributes_add=attributes_add,
            attributes_remove=attributes_remove,
            listing_checks=listing_checks,
            proposed_kyc_level=(
                result["kycLevel"] if result["kycLevel"] != current_kyc_level else None
            ),
            kyc_notes_corpus_hash=(
                corpus_hash
                if kyc_notes and kyc_notes != " ".join(current_kyc_notes.split())
                else None
            ),
            description_source_hash=description["sourceHash"] if description else None,
        )
        kept = [item for item in proposals if item["fingerprint"] not in declined]
        dropped = len(proposals) - len(kept)
        if dropped:
            self.logger.info(
                f"Skipping {dropped} proposal(s) a reviewer already declined"
            )

        kept_keys = {(item["kind"], item["key"]) for item in kept}
        kyc_level_proposal = next(
            (item for item in kept if item["kind"] == "kycLevel"), None
        )
        kyc_notes_proposal = next(
            (item for item in kept if item["kind"] == "kycNotes"), None
        )
        description_proposal = next(
            (item for item in kept if item["kind"] == "description"), None
        )
        by_fingerprint = {
            (item["kind"], item["key"]): item["fingerprint"] for item in kept
        }

        # Only a page actually crawled can anchor a decline. sourceUrl is written
        # by the model, and the prompt asks for the marker line rather than a
        # bare address, so an unchecked key matches no document. A decline
        # against one never lifts, which would bury a proposal for good the
        # first time a reviewer said no to it.
        def surviving(kind: str, items: List[Dict[str, Any]], key: str) -> List[Dict]:
            out = []
            for item in items:
                identity = (kind, str(item[key]))
                if identity not in kept_keys:
                    continue
                source_key = document_key(str(item.get("sourceUrl", "")))
                if source_key not in crawled_keys:
                    if source_key:
                        self.logger.info(
                            f"Proposal cites an unknown source {source_key!r}; "
                            "declining it will not be remembered against a document"
                        )
                    source_key = ""
                out.append(
                    {
                        **item,
                        "fingerprint": by_fingerprint[identity],
                        "sourceUrlKey": source_key,
                    }
                )
            return out

        attributes_add = surviving("attribute:add", attributes_add, "attributeId")
        attributes_remove = surviving(
            "attribute:remove", attributes_remove, "attributeId"
        )
        listing_checks = surviving("listing", listing_checks, "field")

        open_description = description if description_proposal else None
        return {
            "contentHash": corpus_hash,
            "tosReview": {
                "kycLevel": result["kycLevel"],
                "summary": result["summary"],
                "complexity": result["complexity"],
                "highlights": result["highlights"],
            },
            "kycPolicy": {
                # Present only while the level change is still open. Its absence
                # is what tells the admin form there is nothing to decide here.
                "levelFingerprint": (
                    kyc_level_proposal["fingerprint"] if kyc_level_proposal else None
                ),
                "inferredLevel": result["kycLevel"],
                # Same contract as the level: set while the notes are still a
                # decision, absent once declined for this corpus or unchanged.
                "notesFingerprint": (
                    kyc_notes_proposal["fingerprint"] if kyc_notes_proposal else None
                ),
                "notesMd": kyc_notes if kyc_notes_proposal else "",
                "rationale": result["kycLevelRationale"],
            },
            "attributes": {
                "add": attributes_add,
                "remove": attributes_remove,
            },
            "listingChecks": listing_checks,
            "description": {
                # Same contract as the notes: set while the rewrite is open.
                "fingerprint": (
                    description_proposal["fingerprint"]
                    if description_proposal
                    else None
                ),
                "text": open_description["text"] if open_description else "",
                "reasons": open_description["reasons"] if open_description else [],
                "sourceHash": open_description["sourceHash"]
                if open_description
                else None,
            },
            "warnings": result["warnings"],
        }

    def _propose_description(
        self, service: Dict[str, Any], warnings: List[Dict[str, Any]]
    ) -> Optional[Dict[str, Any]]:
        """A rewrite of the description, or None when the current one stands.

        The description is written from the front page and the listing, never
        from the legal corpus, so it is a second call with its own inputs. A
        rewrite that breaks the rule itself is dropped and the reviewer told.
        """
        current = service.get("description") or ""
        urls = list(service.get("serviceUrls") or [])
        homepage = fetch_homepage(urls[0]) if urls else None
        if homepage is None:
            self.logger.info(
                "Front page unreadable; judging the description from the listing"
            )
        result = prompt_description(
            service_name=service["name"],
            current_description=current,
            categories=list(service.get("categories") or []),
            kyc_level=service.get("kycLevel"),
            homepage=dict(homepage) if homepage else None,
        )
        text = " ".join(result["description"].split())
        if result["verdict"] != "rewrite" or text == " ".join(current.split()):
            return None
        broken = check_description(text, service["name"])
        if broken:
            self.logger.warning(f"Dropping description rewrite: breaks {broken}")
            warnings.append(
                {
                    "title": "Description dropped",
                    "bodyMd": "The scan proposed a description that broke the rule it was "
                    f"asked to follow ({', '.join(broken)}). Rescan, or edit it by hand.",
                    "severity": "info",
                }
            )
            return None
        reasons = list(result["reasons"])
        if homepage is None:
            reasons.append(
                "the front page could not be read; written from the listing alone"
            )
        return {"text": text, "reasons": reasons, "sourceHash": homepage_hash(homepage)}

    def _usable_kyc_notes(self, notes: str, warnings: List[Dict[str, Any]]) -> str:
        """The notes as one line, or nothing when they break the format.

        The prompt caps them at two plain sentences because they sit under the
        verdict on the service page. Text past the cap, or carrying structure,
        is not shortened here: a reviewer cannot tell a trimmed proposal from a
        complete one, so it is dropped and the reviewer is told in the warnings.
        """
        collapsed = " ".join(notes.split())
        if not collapsed:
            return ""
        reason = None
        if len(collapsed) > MAX_KYC_NOTES_CHARS:
            reason = (
                f"{len(collapsed)} characters, over the {MAX_KYC_NOTES_CHARS} limit"
            )
        elif KYC_NOTES_BLOCK_MARKER.search(notes) or KYC_NOTES_INLINE_MARKUP.search(
            collapsed
        ):
            reason = (
                "headings, lists, quotes or links are not allowed under the verdict"
            )
        if reason is None:
            return collapsed
        self.logger.warning(f"Dropping KYC notes: {reason}")
        warnings.append(
            {
                "title": "KYC notes dropped",
                "bodyMd": f"The scan wrote KYC policy notes that broke the format ({reason}). "
                "Rescan, or edit the notes on the service.",
                "severity": "info",
            }
        )
        return ""

    def _fingerprint_proposals(
        self,
        service_id: int,
        attributes_add: List[Dict[str, Any]],
        attributes_remove: List[Dict[str, Any]],
        listing_checks: List[Dict[str, Any]],
        proposed_kyc_level: Optional[int],
        kyc_notes_corpus_hash: Optional[str] = None,
        description_source_hash: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """One identity per discrete proposal a reviewer can turn down."""
        proposals: List[Dict[str, Any]] = []

        for kind, items in (
            ("attribute:add", attributes_add),
            ("attribute:remove", attributes_remove),
        ):
            for item in items:
                key = str(item["attributeId"])
                proposals.append(
                    {
                        "kind": kind,
                        "key": key,
                        "fingerprint": scan_fingerprint(service_id, kind, key),
                    }
                )

        for check in listing_checks:
            proposals.append(
                {
                    "kind": "listing",
                    "key": str(check["field"]),
                    "fingerprint": scan_fingerprint(
                        service_id, "listing", str(check["field"])
                    ),
                }
            )

        # Keyed on the level itself, so turning down a move to 3 says nothing
        # about a later move to 4. The corpus is not part of it: a level is read
        # from every document at once, and there is no single clause to watch.
        if proposed_kyc_level is not None:
            proposals.append(
                {
                    "kind": "kycLevel",
                    "key": str(proposed_kyc_level),
                    "fingerprint": scan_fingerprint(
                        service_id, "kycLevel", str(proposed_kyc_level)
                    ),
                }
            )

        # Keyed on the corpus: the model rewords the notes every run, so the
        # text cannot be the identity. Declining them means "not from these
        # documents", and a corpus change is a new proposal.
        if kyc_notes_corpus_hash is not None:
            proposals.append(
                {
                    "kind": "kycNotes",
                    "key": kyc_notes_corpus_hash,
                    "fingerprint": scan_fingerprint(
                        service_id, "kycNotes", kyc_notes_corpus_hash
                    ),
                }
            )

        # Keyed on the front page it was written from, whichever job proposed it,
        # so a decline holds until that page changes.
        if description_source_hash is not None:
            proposals.append(
                {
                    "kind": "description",
                    "key": description_source_hash,
                    "fingerprint": scan_fingerprint(
                        service_id, "description", description_source_hash
                    ),
                }
            )

        return proposals

    def _build_summary_notes(
        self,
        result: DeepScanResultType,
        old_kyc_level: Optional[int],
    ) -> str:
        new_kyc_level = result["kycLevel"]
        kyc_changed = old_kyc_level is not None and old_kyc_level != new_kyc_level

        lines = [
            "AI-Generated Deep Scan: Requires human review",
            "",
            f"KYC level: {old_kyc_level} -> {new_kyc_level}"
            if kyc_changed
            else f"KYC level: {new_kyc_level} (unchanged)",
            f"Highlights: {len(result['highlights'])}",
            f"Attributes to add: {len(result['attributesToAdd'])}",
            f"Attributes to remove: {len(result['attributesToRemove'])}",
            f"Warnings: {len(result['warnings'])}",
        ]

        if result["summary"]:
            lines += ["", "Summary:", result["summary"]]

        return "\n".join(lines)
