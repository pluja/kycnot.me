import { AttributeCategory, EventType } from '@prisma/client'

import {
  AmountSide,
  QuoteError_Type,
  type QuoteError,
  type QuoteResult,
} from '../../generated/aggregator/v1/aggregator'
import { experienceSummaries, summaryWindowDays } from '../experienceQueries'
import { isServicePubliclyReadable } from '../experiences'
import { prisma } from '../prisma'
import { makeUsersFact } from '../serviceAnswers'

import { getQuotes as grpcGetQuotes } from './grpcClient'
import { safeHttpUrl } from './safeUrl'

import type { ExperienceSummaryData } from '../experienceQueries'
import type { Prisma } from '@prisma/client'

export type AggregatorRequest = {
  currencyFrom: string
  currencyTo: string
  sendAmount?: number
  receiveAmount?: number
  /** Restrict the query to these provider slugs. Used by per-provider lazy-loading. */
  serviceSlugs?: string[]
  /** Per-call soft deadline. Separate from the gRPC client deadline; see grpcClient.ts. */
  maxWaitMs?: number
}

export type AggregatorResponse = {
  serviceSlug: string
} & (
  | {
      quote: {
        amountFrom: number
        currencyFrom: string
        currencyTo: string
        amountReceived: number
        exchangeRate: number
        minAmount: number | null
        maxAmount: number | null
        spreadPercent: number | null
        stale: boolean
        approximate: boolean
        /** Percent vs CoinPaprika mid; null when unavailable. */
        marketSpreadPercent: number | null
        deepLinkUrl: string
        orangefrenGuarantee: number | null
        /** An OTC trader reached by chat: the rate is agreed there, not locked in. */
        otcChat: boolean
      }
      error: null
    }
  | {
      quote: null
      error: {
        message: string
        type: 'error' | 'unavailable'
        kind: UnavailableKind | 'other'
        /** The exchange's minimum (amount too low) or maximum (amount too high) send amount, when known. */
        limit: number | null
      }
    }
)

export type UnavailableKind = 'amount-too-high' | 'amount-too-low' | 'pair-unsupported'

const displayServiceSelect = {
  id: true,
  slug: true,
  serviceVisibility: true,
  name: true,
  imageUrl: true,
  overallScore: true,
  privacyScore: true,
  trustScore: true,
  kycLevel: true,
  kycPolicyMd: true,
  verificationStatus: true,
  serviceUrls: true,
  operatingSince: true,
  onionUrls: true,
  i2pUrls: true,
  registrationCountryCode: true,
  registeredCompanyName: true,
  attributes: {
    where: { attribute: { is: { category: AttributeCategory.KYC } } },
    select: {
      note: true,
      attribute: {
        select: {
          id: true,
          type: true,
          title: true,
          description: true,
        },
      },
    },
  },
  events: {
    where: {
      visible: true,
      type: { in: [EventType.WARNING, EventType.ALERT] },
      OR: [{ endedAt: null }, { endedAt: { gte: new Date() } }],
      NOT: { incident: { state: 'RESOLVED' } },
    },
    orderBy: [{ startedAt: 'desc' }],
    select: {
      id: true,
      type: true,
      class: true,
      sentiment: true,
      title: true,
      startedAt: true,
      endedAt: true,
      incident: { select: { state: true } },
    },
    take: 3,
  },
} as const satisfies Prisma.ServiceSelect

// serviceVisibility only decides whether user reports may be shown; it is not sent on.
type DisplayService = Omit<
  Prisma.ServiceGetPayload<{ select: typeof displayServiceSelect }>,
  'serviceVisibility'
>

export type AggregatedResultWithService = AggregatorResponse & {
  service: DisplayService | null
  /** What users reported recently, when the service is public and has reports. */
  usersFact: ReturnType<typeof makeUsersFact>
}

export async function getAggregatedQuotesWithServices(
  input: AggregatorRequest
): Promise<AggregatedResultWithService[]> {
  const { amount, amountSide } = resolveAmount(input)
  if (amount === null) return []
  // Short-circuit: the Go side rejects empty codes with an opaque gRPC error.
  if (!input.currencyFrom || !input.currencyTo) return []

  // Slugs come from the aggregator response, not a hardcoded list, so a new
  // provider surfaces automatically (slug-as-name) until the DB is seeded.
  const response = await grpcGetQuotes({
    currencyFrom: input.currencyFrom,
    currencyTo: input.currencyTo,
    amountSide,
    amount: amount.toString(),
    serviceSlugs: input.serviceSlugs ?? [],
    maxWaitMs: input.maxWaitMs ?? 0,
  })

  const slugs = response.results.map((r) => r.serviceSlug)
  const services =
    slugs.length === 0
      ? []
      : await prisma.service.findMany({
          where: { slug: { in: slugs } },
          select: displayServiceSelect,
        })

  const summaries = await fetchExperienceSummaries(
    services.filter((s) => isServicePubliclyReadable(s.serviceVisibility)).map((s) => s.id)
  )
  const servicesBySlug = new Map(
    services.map(({ serviceVisibility: _visibility, ...service }) => [service.slug, service])
  )

  return response.results.map<AggregatedResultWithService>((r) => {
    const service = servicesBySlug.get(r.serviceSlug) ?? null
    const base = toAggregatorResponse(r, input)
    if (base.quote) {
      base.quote.deepLinkUrl = safeHttpUrl(base.quote.deepLinkUrl) ?? ''
    }
    const summary = service ? summaries.get(service.id) : undefined
    return { ...base, service, usersFact: summary ? makeUsersFact(summary, summaryWindowDays) : null }
  })
}

// fetchExperienceSummaries leaves user reports out when their query fails: the quotes
// are what the visitor came for, and they stay usable without them.
async function fetchExperienceSummaries(serviceIds: number[]) {
  try {
    return await experienceSummaries(serviceIds)
  } catch (error) {
    console.error('Swap quotes: user report summaries failed', error)
    return new Map<number, ExperienceSummaryData>()
  }
}

function resolveAmount(input: AggregatorRequest): { amount: number | null; amountSide: AmountSide } {
  if (input.sendAmount !== undefined && input.sendAmount > 0) {
    return { amount: input.sendAmount, amountSide: AmountSide.AMOUNT_SIDE_SEND }
  }
  if (input.receiveAmount !== undefined && input.receiveAmount > 0) {
    return { amount: input.receiveAmount, amountSide: AmountSide.AMOUNT_SIDE_RECEIVE }
  }
  return { amount: null, amountSide: AmountSide.AMOUNT_SIDE_UNSPECIFIED }
}

function toAggregatorResponse(r: QuoteResult, input: AggregatorRequest): AggregatorResponse {
  if (r.quote) {
    const amountFrom = parseFiniteFloat(r.quote.amountFrom)
    const amountReceived = parseFiniteFloat(r.quote.amountReceived)
    const exchangeRate = parseFiniteFloat(r.quote.exchangeRate)
    return {
      serviceSlug: r.serviceSlug,
      quote: {
        amountFrom,
        currencyFrom: input.currencyFrom,
        currencyTo: input.currencyTo,
        amountReceived,
        exchangeRate,
        minAmount: parseOptionalNumber(r.quote.minAmount),
        maxAmount: parseOptionalNumber(r.quote.maxAmount),
        spreadPercent: parseFiniteFloat(r.quote.spreadPercent),
        stale: r.quote.stale,
        approximate: r.quote.approximate,
        marketSpreadPercent: parseOptionalNumber(r.quote.marketSpreadPercent),
        deepLinkUrl: r.quote.deepLinkUrl,
        orangefrenGuarantee: parseOptionalNumber(r.quote.orangefrenGuarantee),
        otcChat: r.quote.otcChat,
      },
      error: null,
    }
  }
  if (r.error) {
    return {
      serviceSlug: r.serviceSlug,
      quote: null,
      error: {
        message: r.error.message,
        type: errorBucket(r.error),
        kind: errorKind(r.error),
        limit: errorLimit(r.error),
      },
    }
  }
  return {
    serviceSlug: r.serviceSlug,
    quote: null,
    error: { message: 'Empty result', type: 'error', kind: 'other', limit: null },
  }
}

function parseFiniteFloat(raw: string | null | undefined): number {
  return parseOptionalNumber(raw) ?? 0
}

// Preserves the "unknown" vs "zero" distinction: the Go side sends "" when
// it couldn't compute the value (CoinPaprika unreachable, asset missing, ...).
function parseOptionalNumber(raw: string | null | undefined): number | null {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function errorBucket(error: QuoteError): 'error' | 'unavailable' {
  switch (error.type) {
    case QuoteError_Type.TYPE_PAIR_UNSUPPORTED:
    case QuoteError_Type.TYPE_AMOUNT_TOO_LOW:
    case QuoteError_Type.TYPE_AMOUNT_TOO_HIGH:
      return 'unavailable'
    default:
      return 'error'
  }
}

function errorLimit(error: QuoteError): number | null {
  switch (error.type) {
    case QuoteError_Type.TYPE_AMOUNT_TOO_LOW:
      return parseOptionalNumber(error.suggestedMin)
    case QuoteError_Type.TYPE_AMOUNT_TOO_HIGH:
      return parseOptionalNumber(error.suggestedMax)
    default:
      return null
  }
}

function errorKind(error: QuoteError): UnavailableKind | 'other' {
  switch (error.type) {
    case QuoteError_Type.TYPE_PAIR_UNSUPPORTED:
      return 'pair-unsupported'
    case QuoteError_Type.TYPE_AMOUNT_TOO_LOW:
      return 'amount-too-low'
    case QuoteError_Type.TYPE_AMOUNT_TOO_HIGH:
      return 'amount-too-high'
    default:
      return 'other'
  }
}
