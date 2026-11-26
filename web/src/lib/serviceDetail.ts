import { UNPUBLISHED_CASE_STATUSES } from './caseAccess'
import { siteStatusSelect } from './siteStatus'

import type { Prisma } from '@prisma/client'

// serviceDetailSelect is the field set the public service page renders. It is a
// factory rather than a plain const because two relations are scoped to the
// viewer; passing `undefined` for a logged-out visitor would drop the filter
// entirely and return every user's rows, so callers pass an explicit id.
export function serviceDetailSelect(viewerId: number, now: Date) {
  return {
    id: true,
    slug: true,
    name: true,
    description: true,
    kycLevel: true,
    kycPolicyMd: true,
    overallScore: true,
    privacyScore: true,
    trustScore: true,
    verificationStatus: true,
    serviceVisibility: true,
    suggestions: {
      where: { type: 'CREATE_SERVICE' },
      select: { status: true },
      orderBy: { createdAt: 'desc' },
      take: 1,
    },
    verificationSummary: true,
    verificationProofMd: true,
    tosUrls: true,
    serviceUrls: true,
    onionUrls: true,
    i2pUrls: true,
    sites: {
      select: siteStatusSelect(now),
      orderBy: [{ network: 'asc' }, { id: 'asc' }],
    },
    referral: true,
    imageUrl: true,
    listedAt: true,
    approvedAt: true,
    verifiedAt: true,
    createdAt: true,
    acceptedCurrencies: true,
    operatingSince: true,
    registrationCountryCode: true,
    registeredCompanyName: true,
    tosReview: true,
    tosReviewAt: true,
    tosChangedAt: true,
    legalDocuments: {
      select: { checkedAt: true },
      // The oldest fetch among readable documents, so one stuck page cannot hide
      // behind a fresh one. A removed page keeps its last checkedAt forever.
      where: { unreachableAt: null, removedAt: null },
      orderBy: { checkedAt: 'asc' },
      take: 1,
    },
    legalRevisions: {
      select: {
        id: true,
        changeLevel: true,
        summary: true,
        createdAt: true,
        document: { select: { kind: true, url: true } },
      },
      // Only changes worth reading: minor edits are recorded for the audit
      // trail but carry no summary, so they would render as empty rows.
      where: { changeLevel: 'MATERIAL' },
      orderBy: { createdAt: 'desc' },
      take: 10,
    },
    isRecentlyApproved: true,
    strictCommentingEnabled: true,
    proofHint: true,
    contactMethods: {
      select: {
        value: true,
        label: true,
      },
    },
    affiliatedUsers: {
      where: { userId: viewerId },
      select: { id: true },
    },
    attributes: {
      select: {
        note: true,
        attribute: {
          select: {
            id: true,
            slug: true,
            type: true,
            category: true,
            title: true,
            description: true,
            privacyPoints: true,
            trustPoints: true,
          },
        },
      },
    },
    categories: {
      select: {
        icon: true,
        name: true,
        slug: true,
      },
    },
    events: {
      where: {
        visible: true,
        deletedAt: null,
      },
      orderBy: { startedAt: 'desc' },
      select: {
        id: true,
        title: true,
        content: true,
        type: true,
        class: true,
        sentiment: true,
        updatedAt: true,
        origin: true,
        startedAt: true,
        endedAt: true,
        source: true,
        incident: {
          select: {
            type: true,
            severity: true,
            state: true,
            occurredAt: true,
            resolvedAt: true,
            outcome: true,
            amountText: true,
            trustOverride: true,
            // Corroborating reports. Filtered here rather than in the page so an
            // unpublished case can never reach the markup.
            cases: {
              where: { status: { notIn: UNPUBLISHED_CASE_STATUSES } },
              orderBy: { createdAt: 'desc' },
              select: {
                publicId: true,
                title: true,
                status: true,
              },
            },
          },
        },
      },
    },
    verificationRequests: {
      select: {
        id: true,
        userId: true,
      },
    },
    verificationSteps: {
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        evidenceMd: true,
        showBanner: true,
        createdAt: true,
        updatedAt: true,
      },
    },
    internalNotes: {
      select: {
        id: true,
        content: true,
        createdAt: true,
        addedByUser: {
          select: {
            name: true,
            displayName: true,
            picture: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    },
  } satisfies Prisma.ServiceSelect
}

export type ServiceDetail = Prisma.ServiceGetPayload<{
  select: ReturnType<typeof serviceDetailSelect>
}>
