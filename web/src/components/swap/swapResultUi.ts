import { safeHttpUrl } from '../../lib/exchange/safeUrl'
import { buildGoHref } from '../../lib/goLink'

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
        otcChat?: boolean
      }
      error: null
    }
  | {
      quote: null
      error: unknown
    }
)

export type OtherAmountOption = {
  serviceSlug: string
  name: string
  imageUrl: string | null
  kind: 'amount-too-high' | 'amount-too-low'
  /** The send amount this exchange starts at (too low) or stops at (too high). */
  limit: number
}

// findOtherAmountOptions lists the exchanges that would quote this pair at another send
// amount: those needing more first, smallest minimum first, then those needing less.
export function findOtherAmountOptions(
  results: {
    serviceSlug: string
    service: { name: string; imageUrl: string | null } | null
    error: { kind: string; limit: number | null } | null
  }[]
): OtherAmountOption[] {
  const options = results.flatMap(({ serviceSlug, service, error }): OtherAmountOption[] => {
    const kind = error?.kind
    const limit = error?.limit ?? null
    if (!service || limit === null || (kind !== 'amount-too-low' && kind !== 'amount-too-high')) return []
    return [{ serviceSlug, name: service.name, imageUrl: service.imageUrl, kind, limit }]
  })
  const needingMore = options.filter((option) => option.kind === 'amount-too-low')
  const needingLess = options.filter((option) => option.kind === 'amount-too-high')
  return [
    ...needingMore.sort((left, right) => left.limit - right.limit),
    ...needingLess.sort((left, right) => right.limit - left.limit),
  ]
}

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

// makeAlignedAmountFormatter formats amounts with the decimals the most precise one
// needs, so every amount in a column lines up digit for digit.
export function makeAlignedAmountFormatter(amounts: number[]): (amount: number) => string {
  const fractionDigits = Math.max(0, ...amounts.map(countFractionDigits))
  return (amount) =>
    amount.toLocaleString(undefined, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    })
}

export function formatSwapRate(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 })
}

export function formatDisplayAmount(value: number, approximate = false): string {
  return `${approximate ? '~' : ''}${formatSwapAmount(value)}`
}

// formatSwapPercent uses a real minus sign so it is as wide as the plus in a monospace column.
export function formatSwapPercent(value: number): string {
  const rounded = Number(value.toFixed(2))
  const sign = rounded > 0 ? '+' : rounded < 0 ? '−' : ''
  return `${sign}${Math.abs(rounded).toFixed(2)}%`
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

const GUARANTEE_LIMITS =
  "It does not cover anything the provider's own terms allow, such as an ID check under its KYC policy."

export function describeGuaranteeCoverage(
  quote: QuoteGuaranteeInfo | null | undefined
): { percent: number | null; tooltip: string } | null {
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
      percent: null,
      tooltip: `Guarantee against this provider scamming you. It is set in BTC, so we can't tell how much of this swap it covers. ${GUARANTEE_LIMITS}`,
    }
  }

  const roundedPercent = Math.min(100, Math.max(0, Math.round(coveredPercent)))
  return {
    percent: roundedPercent,
    tooltip: `Guarantee: ${String(roundedPercent)}% of this swap is protected against this provider scamming you. ${GUARANTEE_LIMITS}`,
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

// findBestRateServiceSlug skips OTC chat quotes: their rate is agreed in a chat, not locked in.
export function findBestRateServiceSlug<T extends SortableSwapResult>(
  results: T[],
  amountSide: SwapAmountSide
): string | null {
  const lockedInQuotes = withQuotes(results).filter((item) => !item.quote.otcChat)
  return (
    findFirstBest(lockedInQuotes, (left, right) => compareRates(left.quote, right.quote, amountSide))
      ?.serviceSlug ?? null
  )
}

export type SwapReference = 'best' | 'market'

// deriveMarketRate recovers the market rate, in units received per unit sent, from a
// quote's effective rate (fees included) and its distance from the market, which the
// aggregator measures on that same effective rate.
export function deriveMarketRate(quote: {
  amountFrom: number
  amountReceived: number
  marketSpreadPercent: number | null
}): number | null {
  if (quote.marketSpreadPercent === null || quote.amountFrom <= 0) return null
  const factor = 1 - quote.marketSpreadPercent / 100
  const marketRate = quote.amountReceived / quote.amountFrom / factor
  return factor > 0 && Number.isFinite(marketRate) && marketRate > 0 ? marketRate : null
}

// findMarketRate reads the market rate off the best fresh quote that knows its spread. A
// cached quote's spread was measured against an older market, so it is skipped.
export function findMarketRate<
  T extends {
    quote: {
      amountFrom: number
      amountReceived: number
      marketSpreadPercent: number | null
      stale: boolean
    } | null
  },
>(results: (SortableSwapResult & T)[], amountSide: SwapAmountSide): number | null {
  for (const { quote } of sortSwapResults(results, 'rate', amountSide)) {
    if (!quote || quote.stale) continue
    const marketRate = deriveMarketRate(quote)
    if (marketRate !== null) return marketRate
  }
  return null
}

// marketAmountFor converts the amount the user typed to the other side at the market rate.
export function marketAmountFor(typedAmount: number, amountSide: SwapAmountSide, marketRate: number): number {
  return amountSide === 'send' ? typedAmount * marketRate : typedAmount / marketRate
}

// compareSwapAmounts measures an amount against a reference amount on the same side. The
// label is the signed change in the amount on screen; shortfall is how much worse that
// is for the user, for colouring.
export function compareSwapAmounts(
  amount: number,
  referenceAmount: number,
  amountSide: SwapAmountSide,
  reference: SwapReference
): { shortfall: number; label: string; description: string } {
  const change = (amount / referenceAmount - 1) * 100
  const referenceLabel = reference === 'market' ? 'at the market rate' : 'with the best quote'
  const verb = amountSide === 'send' ? 'receive' : 'send'
  const percent = Math.abs(change).toFixed(2)
  const description =
    percent === '0.00'
      ? `You ${verb} the same as ${referenceLabel}`
      : `You ${verb} ${percent}% ${change < 0 ? 'less' : 'more'} than ${referenceLabel}`
  return {
    shortfall: amountSide === 'send' ? -change : change,
    label: formatSwapPercent(change),
    description,
  }
}

// splitSharedPrefix separates the leading characters an amount has in common with a
// reference amount, so the digits that actually differ can stand out. Amounts of
// different lengths do not line up digit for digit, so they share nothing.
export function splitSharedPrefix(amount: string, reference: string): { shared: string; distinct: string } {
  if (amount.length !== reference.length) return { shared: '', distinct: amount }
  let sharedLength = 0
  while (sharedLength < amount.length && amount[sharedLength] === reference[sharedLength]) sharedLength++
  return { shared: amount.slice(0, sharedLength), distinct: amount.slice(sharedLength) }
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
