import { orderBy } from 'lodash-es'

import { getIncidentSeverityInfo } from '../constants/incidentSeverities'
import { getVerificationStatusInfo } from '../constants/verificationStatus'

import { summaryVerdict, verdictCounts } from './experienceVerdict'
import { countOf } from './pluralize'
import { stripMarkdown } from './strings'
import { formatDaysAgo } from './timeAgo'

import type { ExperienceSummaryData } from './experienceQueries'
import type {
  AttributeCategory,
  AttributeType,
  IncidentSeverity,
  IncidentState,
  VerificationStatus,
} from '@prisma/client'

// Caveat is a negative attribute as the reader should see it. `note` is the per-service detail, which
// says the specific thing the shared title cannot.
export type Caveat = {
  title: string
  note?: string | null
  // href anchors the full attribute card further down the page.
  href?: string
}

export type ServiceAnswer = {
  tone: 'bad' | 'caution' | 'good' | 'unknown'
  // answer is short enough to read at a glance, e.g. "No, guaranteed".
  answer: string
  // detail is one sentence of why, in the reader's terms rather than the model's.
  detail: string
  // detailMd is the same text with its bold kept, for the page; `detail` is the plain copy.
  detailMd?: string
  // caveats are named exceptions to the headline, costliest first.
  caveats?: Caveat[]
  // answerHref links the headline itself, when it is a caveat that would otherwise be listed again below it.
  answerHref?: string
  // incidents are the ones behind the headline, worst first, each linking to its card.
  incidents?: IncidentLink[]
}

export type IncidentLink = { title: string; href: string; note: string; kind: 'incident' | 'warning' }

const cleanTitle = (title: string) => title.replace(/[.;,]+$/, '')

const incidentAnchor = (eventId: number) => `event-${String(eventId)}`
export const checkAnchor = (stepId: number) => `check-${String(stepId)}`

export const attributeAnchor = (slug: string) => `attribute-${slug}`

// makeKycAnswer answers "will it ask for your ID?".
//
// The headline follows the level, with one exception: a guaranteed no-KYC service that carries a
// KYC-category caveat (a partner, a seller, a refund path that can ask) reads "by them", since the
// guarantee stops at their own door. KYC caveats are listed under the headline, unless a written policy
// summary exists, which already says the specific thing.
export function makeKycAnswer(
  kycLevel: number,
  kycCaveats: Caveat[] = [],
  kycPolicyMd?: string | null,
  isFlaggedScam = false
): ServiceAnswer {
  // A green KYC verdict beside a red scam verdict reads as an endorsement.
  if (isFlaggedScam) {
    return {
      tone: 'bad',
      answer: 'Flagged as a scam',
      detail: 'Whatever its KYC policy says, do not use it.',
    }
  }
  const base = baseKycAnswer(kycLevel)
  const policy = kycPolicyMd ? stripMarkdown(kycPolicyMd) : ''
  if (policy && kycPolicyMd) return { ...base, detail: policy, detailMd: kycPolicyMd }
  // Once the headline already says yes there is nothing left to qualify.
  if (kycCaveats.length === 0 || base.tone === 'bad') return base
  // A guarantee from the service is not a guarantee from its partners, and the
  // KYC category holds exactly the attributes that say someone else may ask.
  if (kycLevel === 0) {
    return {
      tone: 'caution',
      answer: 'No KYC by them',
      detail: 'They never ask for ID themselves. A partner they route you through might:',
      caveats: kycCaveats,
    }
  }
  return { ...base, caveats: kycCaveats }
}

function baseKycAnswer(kycLevel: number): ServiceAnswer {
  switch (kycLevel) {
    case 0:
      return {
        tone: 'good',
        answer: 'No KYC, guaranteed',
        detail: 'Their terms state that identity verification will never be requested.',
      }
    case 1:
      return {
        tone: 'caution',
        answer: 'No KYC mentioned',
        detail: "Their terms don't mention ID checks, but they don't rule them out either.",
      }
    case 2:
      return {
        tone: 'caution',
        answer: 'KYC only in rare cases',
        detail:
          'No routine ID checks, but they may ask if a legal order or their own risk review compels them.',
      }
    case 3:
      return {
        tone: 'bad',
        answer: 'Can demand KYC without warning',
        detail:
          'They can demand ID mid-flow, from AML checks or partner rules, and hold what is in progress until you comply.',
      }
    default:
      return {
        tone: 'bad',
        answer: 'KYC required',
        detail: 'Identity verification is required to use the main features.',
      }
  }
}

type OpenIncident = {
  id: number
  title: string
  severity: IncidentSeverity
  state: IncidentState
  occurredAt: Date
  resolvedAt: Date | null
}

// OpenWarning is a warning-class event with no end date: a live problem short of an incident.
export type OpenWarning = {
  id: number
  title: string
  startedAt: Date
}

type SafetyInput = {
  verificationStatus: VerificationStatus
  // incidents still carry a trust penalty. A resolved one stays here until its decay window ends (90 days
  // to 18 months by severity), which is what "recent" means below. Faded ones do not count.
  incidents: OpenIncident[]
  // warnings are the open ones, listed under any incident verdict and a verdict of their own without one.
  warnings?: OpenWarning[]
  // reviewDepth below IN_DEPTH means nobody vouches for the attributes, so a low score means "unknown".
  reviewDepth: ReviewDepth
  // caveats is the trust half of `pickCaveats`.
  caveats: Caveat[]
  // checks are the review checks that failed or raised a warning, each linking to its entry.
  checks: FlaggedCheck[]
  // recentlyApprovedAt is set while a listing counts as recently approved, so a clean record is also a short one.
  recentlyApprovedAt: Date | null
}

// ReviewDepth is how far the team has looked: BASIC is a listed community service that passed the spam and
// eligibility check, NONE is a page outside the directory whose attributes nobody on the team vouches for.
export type ReviewDepth = 'BASIC' | 'IN_DEPTH' | 'NONE'

export type FlaggedCheck = { title: string; href: string; failed: boolean }

// TONE_BY_SEVERITY sets how far an ongoing incident overrides the rest of the answer. LOW is worth the
// alert box above the panel but not a change of verdict; a patched server list is not a reason to stay away.
const TONE_BY_SEVERITY: Record<IncidentSeverity, Extract<ServiceAnswer['tone'], 'bad' | 'caution'> | null> = {
  LOW: null,
  MEDIUM: 'caution',
  HIGH: 'bad',
  CRITICAL: 'bad',
}

const monthFormatter = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric' })

function ongoingHeadline(incidents: number, warnings: number, tone: 'bad' | 'caution'): string {
  if (incidents > 0 && warnings > 0) {
    return `${countOf(incidents, 'incident', 'incidents')} and ${countOf(warnings, 'warning', 'warnings')} ongoing`
  }
  if (incidents > 0) {
    if (tone === 'caution') return 'Open incident'
    return incidents === 1 ? 'Ongoing incident' : `${String(incidents)} ongoing incidents`
  }
  return warnings === 1 ? 'Ongoing warning' : `${String(warnings)} ongoing warnings`
}

// makeSafetyAnswer answers "is your money safe here?".
//
// An ongoing incident outranks the score. The score is a slow-moving average; a service currently
// holding people's funds is a fact about today. A resolved incident still inside its decay window reads
// as recent: named, in caution, and left to the reader to weigh.
export function makeSafetyAnswer({
  verificationStatus,
  incidents,
  warnings = [],
  reviewDepth,
  caveats,
  checks,
  recentlyApprovedAt,
}: SafetyInput): ServiceAnswer {
  if (verificationStatus === 'VERIFICATION_FAILED') {
    return {
      tone: 'bad',
      answer: 'Flagged as a scam',
      detail: 'This service failed our checks. Do not use it.',
    }
  }

  // Our own failed or warned checks ride along under any incident verdict.
  const flaggedChecks = checks.map((check) => ({ title: check.title, href: check.href }))

  const warningLinks: IncidentLink[] = warnings.map((warning) => ({
    title: cleanTitle(warning.title),
    href: `#${incidentAnchor(warning.id)}`,
    note: `Since ${monthFormatter.format(warning.startedAt)}`,
    kind: 'warning',
  }))

  const ongoing = orderBy(
    incidents.filter((incident) => incident.state === 'ONGOING'),
    (incident) => getIncidentSeverityInfo(incident.severity).order,
    'desc'
  )
  const ongoingLinks = ongoing.map(
    (incident): IncidentLink => ({
      title: cleanTitle(incident.title),
      href: `#${incidentAnchor(incident.id)}`,
      note: `Unresolved since ${monthFormatter.format(incident.occurredAt)}`,
      kind: 'incident',
    })
  )
  const worst = ongoing[0]
  const tone = worst && TONE_BY_SEVERITY[worst.severity]
  if (worst && tone) {
    return {
      tone,
      answer: ongoingHeadline(ongoing.length, warningLinks.length, tone),
      detail: '',
      incidents: [...ongoingLinks, ...warningLinks],
      caveats: flaggedChecks,
    }
  }

  const recent = orderBy(
    incidents.filter((incident) => incident.state === 'RESOLVED'),
    (incident) => getIncidentSeverityInfo(incident.severity).order,
    'desc'
  )
  if (recent.length > 0) {
    return {
      tone: 'caution',
      answer:
        warningLinks.length > 0
          ? `${countOf(recent.length, 'recent incident', 'recent incidents')} and ${countOf(warningLinks.length, 'warning', 'warnings')} ongoing`
          : recent.length > 1
            ? 'Recent incidents'
            : 'Recent incident',
      detail: '',
      incidents: [
        // Any ongoing incident here is LOW: listed first, since it is still open.
        ...ongoingLinks,
        ...recent.map(
          (incident): IncidentLink => ({
            title: cleanTitle(incident.title),
            href: `#${incidentAnchor(incident.id)}`,
            note: incident.resolvedAt ? `Resolved ${monthFormatter.format(incident.resolvedAt)}` : 'Resolved',
            kind: 'incident',
          })
        ),
        ...warningLinks,
      ],
      caveats: flaggedChecks,
    }
  }

  // A live warning is a fact about today, like an open incident, only smaller.
  if (warningLinks.length > 0) {
    return {
      tone: 'caution',
      answer: ongoingHeadline(ongoing.length, warningLinks.length, 'caution'),
      detail: '',
      incidents: [...ongoingLinks, ...warningLinks],
      caveats: flaggedChecks,
    }
  }

  if (reviewDepth !== 'IN_DEPTH') {
    const recordLine =
      ongoing.length > 0 ? 'Nothing beyond the notice above.' : 'No incidents or warnings so far.'
    const reviewLine =
      reviewDepth === 'BASIC' ? "We haven't tested this service." : "Our team hasn't verified its details."
    return {
      tone: 'unknown',
      answer: ongoing.length > 0 ? 'Nothing serious on record' : 'Nothing on record',
      detail: `${recordLine} ${reviewLine}`,
      caveats: flaggedChecks,
    }
  }
  // A check we ran and that went wrong outranks the tidy "nothing on record":
  // it is our own finding, not a policy clause.
  if (checks.length > 0) {
    const failed = checks.filter((check) => check.failed)
    const checkPhrase = (n: number, one: string, many: string) => (n === 1 ? one : `${String(n)} ${many}`)
    return {
      tone: failed.length > 0 ? 'bad' : 'caution',
      answer:
        failed.length > 0
          ? checkPhrase(failed.length, 'A check failed', 'checks failed')
          : checkPhrase(checks.length, 'A check raised a warning', 'checks raised warnings'),
      detail: '',
      caveats: flaggedChecks,
    }
  }

  const shortRecord = recentlyApprovedAt
    ? `Approved ${formatDaysAgo(recentlyApprovedAt)}, so the record is short.`
    : ''

  // The costliest caveat is the headline: "May freeze or seize funds" tells the
  // reader something, "2 caveats" only tells them to keep reading. Caveats
  // arrive sorted, costliest first.
  const first = caveats[0]
  // A lone caveat with nothing to add beyond its title is the headline already; listing it again repeats it.
  if (first && caveats.length === 1 && !first.note?.trim() && ongoing.length === 0) {
    return {
      tone: 'caution',
      answer: first.title,
      detail: [shortRecord, 'Nothing on record against it.'].filter(Boolean).join(' '),
      answerHref: first.href,
    }
  }
  if (first) {
    const others = caveats.length - 1
    return {
      tone: 'caution',
      answer: others === 0 ? first.title : `${first.title}, and ${String(others)} more`,
      detail: [
        shortRecord,
        ongoing.length > 0
          ? 'Nothing serious beyond the notice above.'
          : others === 0
            ? 'Nothing on record against it. One thing to know:'
            : 'Nothing on record against it, but worth knowing before you use it:',
      ]
        .filter(Boolean)
        .join(' '),
      caveats,
    }
  }

  // A LOW incident is still open at this point, and "nothing on record" would
  // contradict the notice sitting right above the panel. The score itself is
  // never read: it is one weighting of these same facts, not a fact.
  const record =
    ongoing.length > 0 ? 'Reviewed. Nothing serious beyond the notice above.' : 'Reviewed and clean so far.'

  return {
    tone: 'good',
    answer: 'Nothing negative on record',
    detail: [record, shortRecord].filter(Boolean).join(' '),
  }
}

type CaveatSource = Omit<Caveat, 'href'> & {
  slug: string
  category: AttributeCategory
  type: AttributeType
  privacyPoints: number
  trustPoints: number
}

// pickCaveats splits a service's attributes into the caveats each question shows.
//
// Category is the routing: KYC attributes qualify the ID answer, TRUST ones the trust answer, and PRIVACY
// ones stay in the list below. A moderator marks "listed but not a concern" the way they already do, with
// type INFO or zero points, so no extra field is needed. The costliest come first because only the first
// couple are shown.
export function pickCaveats(attributes: CaveatSource[]): { kyc: Caveat[]; trust: Caveat[] } {
  const concerns = orderBy(
    attributes.filter(
      (attribute) =>
        (attribute.type === 'BAD' || attribute.type === 'WARNING') &&
        attribute.privacyPoints + attribute.trustPoints !== 0
    ),
    (attribute) => attribute.privacyPoints + attribute.trustPoints,
    'asc'
  )
  const toCaveat = ({ title, note, slug }: CaveatSource): Caveat => ({
    title,
    note,
    href: `#${attributeAnchor(slug)}`,
  })

  return {
    kyc: concerns.filter((attribute) => attribute.category === 'KYC').map(toCaveat),
    trust: concerns.filter((attribute) => attribute.category === 'TRUST').map(toCaveat),
  }
}

// answerText renders the answer as one plain sentence, for structured data.
export function answerText({ answer, detail, caveats = [], incidents = [] }: ServiceAnswer): string {
  const caveatText = caveats.map((caveat) => (caveat.note?.trim() ? caveat.note : caveat.title)).join('; ')
  const incidentText = incidents
    .map((incident) => `${incident.title} (${incident.note.toLowerCase()})`)
    .join('; ')
  return [`${answer}.`, detail, incidentText && `${incidentText}.`, caveatText && `${caveatText}.`]
    .filter(Boolean)
    .join(' ')
}

export function hasBeenReviewed(verificationStatus: VerificationStatus): boolean {
  return getVerificationStatusInfo(verificationStatus).reviewed
}

// makeUsersFact is what the safety answer says about recent user experiences, or null when there are none.
export function makeUsersFact(summary: ExperienceSummaryData, windowDays: number) {
  if (!summary.latestAt) return null
  const count = summary.total === 0 ? 'No' : summary.total.toLocaleString()
  const period = `in ${String(windowDays)} days`
  return {
    verdict: summaryVerdict(summary),
    counts: verdictCounts(summary).counts,
    detail: `${count} user ${summary.total === 1 ? 'experience' : 'experiences'} ${period}`,
    reportsLabel: `${count} ${summary.total === 1 ? 'report' : 'reports'} ${period}`,
  }
}
