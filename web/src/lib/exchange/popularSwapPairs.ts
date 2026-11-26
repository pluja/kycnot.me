import { prisma } from '../prisma'

import type { SwapPair } from './swapPageInfoCore'

const WINDOW_DAYS = 30
const CANDIDATE_LIMIT = 50
const CACHE_TTL_MS = 60 * 60_000

let cache: { pairs: SwapPair[]; expiresAt: number } | null = null

// getMostSwappedPairs ranks pairs by provider click-outs over the last 30 days. The ranking moves
// slowly and the swap page renders on every quote, so it is cached for an hour.
export async function getMostSwappedPairs(): Promise<SwapPair[]> {
  if (cache && Date.now() < cache.expiresAt) return cache.pairs

  const since = new Date()
  since.setUTCHours(0, 0, 0, 0)
  since.setUTCDate(since.getUTCDate() - WINDOW_DAYS + 1)

  const rows = await prisma.stat.groupBy({
    by: ['fromCurrency', 'toCurrency'],
    where: {
      kind: 'swap.clickout',
      day: { gte: since },
      fromCurrency: { not: null },
      toCurrency: { not: null },
    },
    _sum: { count: true },
    orderBy: { _sum: { count: 'desc' } },
    take: CANDIDATE_LIMIT,
  })

  const pairs = rows.flatMap(({ fromCurrency, toCurrency }) =>
    fromCurrency && toCurrency ? [{ from: fromCurrency, to: toCurrency }] : []
  )
  cache = { pairs, expiresAt: Date.now() + CACHE_TTL_MS }
  return pairs
}
