import { getEventDisplay, pickPrimaryEvent } from '../../lib/eventKind'
import { safeHttpUrl } from '../../lib/exchange/safeUrl'
import { buildGoHref } from '../../lib/goLink'

import type { DisplayableEvent, EventDisplay } from '../../lib/eventKind'
import type { AggregatedResultWithService } from '../../lib/exchange/aggregator'

export type SwapAmountSide = 'receive' | 'send'
export type SwapSortBy = 'kyc' | 'rate' | 'score'

type QuoteGuaranteeInfo = {
  orangefrenGuarantee: number | null
  amountFrom: number
  amountReceived: number
  currencyFrom: string
  currencyTo: string
}

type SortableSwapResult = {
  serviceSlug: string
  service: {
    overallScore: number
    kycLevel: number | string
  } | null
} & (
  | {
      quote: {
        amountFrom: number
        amountReceived: number
      }
      error: null
    }
  | {
      quote: null
      error: unknown
    }
)

export function formatSwapAmount(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 8 })
}

const MAX_SWAP_FRACTION_DIGITS = 8

function countFractionDigits(value: number): number {
  const parts = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: MAX_SWAP_FRACTION_DIGITS,
  }).formatToParts(value)
  return parts.find((part) => part.type === 'fraction')?.value.length ?? 0
}

// formatAlignedSwapAmounts gives every amount the same number of decimals so the digits line up.
export function formatAlignedSwapAmounts<T>(
  items: T[],
  amountOf: (item: T) => number
): { item: T; amount: string }[] {
  const fractionDigits = Math.max(0, ...items.map((item) => countFractionDigits(amountOf(item))))
  return items.map((item) => ({
    item,
    amount: amountOf(item).toLocaleString(undefined, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }),
  }))
}

export function formatSwapRate(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 })
}

export function formatDisplayAmount(value: number, approximate = false): string {
  return `${approximate ? '~' : ''}${formatSwapAmount(value)}`
}

export function formatSwapPercent(value: number): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
}

export function describeBestComparison(
  percent: number | null | undefined,
  amountSide: SwapAmountSide,
  isBest: boolean
): string {
  if (isBest || percent == null) {
    return amountSide === 'send' ? 'Most received' : 'Cheapest quote'
  }

  return amountSide === 'send'
    ? `${percent.toFixed(2)}% less than best`
    : `${percent.toFixed(2)}% more than cheapest`
}

export function describeMarketComparison(percent: number): string {
  if (percent < 0) return `${Math.abs(percent).toFixed(2)}% better than market`
  if (percent > 0) return `${percent.toFixed(2)}% worse than market`
  return 'At market rate'
}

export function describeSortOrder(
  amountSide: SwapAmountSide,
  currencyFromCode: string,
  currencyToCode: string
): string {
  return amountSide === 'send'
    ? `Sorted by most ${currencyToCode} received for the same ${currencyFromCode} amount.`
    : `Sorted by the lowest ${currencyFromCode} required for the same ${currencyToCode} amount.`
}

export function describeGuaranteeCoverage(
  quote: QuoteGuaranteeInfo | null | undefined
): { summaryLabel: string; tooltipLabel: string } | null {
  if (quote?.orangefrenGuarantee == null || quote.orangefrenGuarantee <= 0) return null

  const fromBase = quote.currencyFrom.split('@')[0]?.toLowerCase() ?? ''
  const toBase = quote.currencyTo.split('@')[0]?.toLowerCase() ?? ''

  let coveredPercent: number | null = null
  if (fromBase === 'btc' && quote.amountFrom > 0) {
    coveredPercent = (quote.orangefrenGuarantee / quote.amountFrom) * 100
  } else if (toBase === 'btc' && quote.amountReceived > 0) {
    coveredPercent = (quote.orangefrenGuarantee / quote.amountReceived) * 100
  }

  if (coveredPercent == null || !Number.isFinite(coveredPercent)) {
    return {
      summaryLabel: 'Guarantee Available',
      tooltipLabel: 'Guarantee Available',
    }
  }

  const roundedPercent = Math.min(100, Math.max(0, Math.round(coveredPercent)))
  return {
    summaryLabel: `Guarantee: ${String(roundedPercent)}% covered`,
    tooltipLabel: `Guarantee Available: ${String(roundedPercent)}% covered`,
  }
}

type RateComparable = { amountFrom: number; amountReceived: number }

// compareRates is negative when left is the better quote for this amount side.
function compareRates(left: RateComparable, right: RateComparable, amountSide: SwapAmountSide): number {
  return amountSide === 'send'
    ? right.amountReceived - left.amountReceived
    : left.amountFrom - right.amountFrom
}

type QuotedSwapResult<T extends SortableSwapResult> = T & { quote: NonNullable<T['quote']> }

function withQuotes<T extends SortableSwapResult>(results: T[]): QuotedSwapResult<T>[] {
  return results.filter((item): item is QuotedSwapResult<T> => item.quote !== null)
}

// findFirstBest keeps the earliest item on ties.
function findFirstBest<T>(items: T[], compare: (left: T, right: T) => number): T | null {
  let best: T | null = null
  for (const item of items) {
    if (best === null || compare(item, best) < 0) best = item
  }
  return best
}

export function sortSwapResults<T extends SortableSwapResult>(
  results: T[],
  sortBy: SwapSortBy,
  amountSide: SwapAmountSide
): T[] {
  const withIndex = results.map((item, index) => ({ item, index }))
  withIndex.sort((left, right) => {
    const byQuotePresence = Number(right.item.quote !== null) - Number(left.item.quote !== null)
    if (byQuotePresence !== 0) return byQuotePresence
    if (left.item.quote === null || right.item.quote === null) {
      return left.index - right.index
    }

    if (sortBy === 'score') {
      const scoreDelta =
        (right.item.service?.overallScore ?? Number.NEGATIVE_INFINITY) -
        (left.item.service?.overallScore ?? Number.NEGATIVE_INFINITY)
      if (scoreDelta !== 0) return scoreDelta
    } else if (sortBy === 'kyc') {
      const kycDelta =
        Number(left.item.service?.kycLevel ?? Number.POSITIVE_INFINITY) -
        Number(right.item.service?.kycLevel ?? Number.POSITIVE_INFINITY)
      if (kycDelta !== 0) return kycDelta
    }

    const rateDelta = compareRates(left.item.quote, right.item.quote, amountSide)
    if (rateDelta !== 0) return rateDelta

    return left.index - right.index
  })
  return withIndex.map(({ item }) => item)
}

export function findBestRateServiceSlug<T extends SortableSwapResult>(
  results: T[],
  amountSide: SwapAmountSide
): string | null {
  return (
    findFirstBest(withQuotes(results), (left, right) => compareRates(left.quote, right.quote, amountSide))
      ?.serviceSlug ?? null
  )
}

export type SwapPickKind = 'best-rate' | 'least-kyc' | 'top-score'

const MIN_QUOTES_FOR_PICKS = 2

// findSwapPicks returns the best rate, least KYC and highest score quotes, merging
// kinds when one provider wins several. Ties fall back to the better rate.
export function findSwapPicks<T extends SortableSwapResult>(
  results: T[],
  amountSide: SwapAmountSide
): { item: QuotedSwapResult<T>; kinds: SwapPickKind[] }[] {
  const quoted = withQuotes(results)
  if (quoted.length < MIN_QUOTES_FOR_PICKS) return []

  const byRate = (left: QuotedSwapResult<T>, right: QuotedSwapResult<T>) =>
    compareRates(left.quote, right.quote, amountSide)
  const listed = quoted.filter((item) => item.service !== null)
  const winners: [SwapPickKind, QuotedSwapResult<T> | null][] = [
    ['best-rate', findFirstBest(quoted, byRate)],
    [
      'least-kyc',
      findFirstBest(
        listed,
        (left, right) =>
          Number(left.service?.kycLevel) - Number(right.service?.kycLevel) || byRate(left, right)
      ),
    ],
    [
      'top-score',
      findFirstBest(
        listed,
        (left, right) =>
          (right.service?.overallScore ?? 0) - (left.service?.overallScore ?? 0) || byRate(left, right)
      ),
    ],
  ]

  const picks: { item: QuotedSwapResult<T>; kinds: SwapPickKind[] }[] = []
  for (const [kind, item] of winners) {
    if (item === null) continue
    const existing = picks.find((pick) => pick.item.serviceSlug === item.serviceSlug)
    if (existing) existing.kinds.push(kind)
    else picks.push({ item, kinds: [kind] })
  }
  return picks
}

export type SwapComparisonBasis = 'best' | 'market'

// makeSwapComparison picks the percentage a row shows against the market rate,
// or against the best quote when there is no market rate for the pair.
export function makeSwapComparison(
  quote: { marketSpreadPercent: number | null; spreadPercent: number | null },
  basis: SwapComparisonBasis,
  amountSide: SwapAmountSide
): { percent: number; description: string } | null {
  if (basis === 'market') {
    if (quote.marketSpreadPercent === null) return null
    return {
      percent: quote.marketSpreadPercent,
      description: describeMarketComparison(quote.marketSpreadPercent),
    }
  }
  if (quote.spreadPercent === null) return null
  return {
    percent: quote.spreadPercent,
    description: describeBestComparison(quote.spreadPercent, amountSide, quote.spreadPercent === 0),
  }
}

// makeSwapHref sends known services through /go so clickouts are counted.
// Providers missing from our database fall back to the direct deep link.
export function makeSwapHref(item: AggregatedResultWithService): string {
  const { quote, service } = item
  if (!quote) return '#'
  const deepLinkHref = safeHttpUrl(quote.deepLinkUrl) ?? safeHttpUrl(service?.serviceUrls[0]) ?? '#'
  if (!service || deepLinkHref === '#') return deepLinkHref
  return buildGoHref({
    slug: service.slug,
    deepLinkUrl: deepLinkHref,
    from: quote.currencyFrom,
    to: quote.currencyTo,
  })
}

/// makeActiveEventBadge reduces a service's active warnings to the single badge a
/// swap row shows. The aggregator has already filtered the list to active
/// warnings and alerts, so only severity ranking is left to do.
export function makeActiveEventBadge<T extends DisplayableEvent & { title: string }>(
  events: readonly T[]
): { title: string; display: EventDisplay; totalCount: number } | null {
  const primaryEvent = pickPrimaryEvent(events)
  if (!primaryEvent) return null
  return {
    title: primaryEvent.title,
    display: getEventDisplay(primaryEvent),
    totalCount: events.length,
  }
}
