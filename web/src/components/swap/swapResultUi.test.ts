/* eslint-disable @typescript-eslint/no-floating-promises */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  describeGuaranteeCoverage,
  formatSwapPercent,
  compareSwapAmounts,
  deriveMarketRate,
  findMarketRate,
  findOtherAmountOptions,
  marketAmountFor,
  splitSharedPrefix,
  findBestRateServiceSlug,
  makeAlignedAmountFormatter,
  sortSwapResults,
} from './swapResultUi'

test('sortSwapResults keeps best rate order for send side', () => {
  const sorted = sortSwapResults(
    [
      {
        serviceSlug: 'b',
        service: { overallScore: 80, kycLevel: 2 },
        quote: { amountFrom: 1, amountReceived: 9 },
        error: null,
      },
      {
        serviceSlug: 'a',
        service: { overallScore: 70, kycLevel: 1 },
        quote: { amountFrom: 1, amountReceived: 10 },
        error: null,
      },
    ],
    'rate',
    'send'
  )
  assert.deepEqual(
    sorted.map((item) => item.serviceSlug),
    ['a', 'b']
  )
})

test('sortSwapResults sorts by score descending with rate fallback', () => {
  const sorted = sortSwapResults(
    [
      {
        serviceSlug: 'low',
        service: { overallScore: 60, kycLevel: 1 },
        quote: { amountFrom: 1, amountReceived: 12 },
        error: null,
      },
      {
        serviceSlug: 'high',
        service: { overallScore: 90, kycLevel: 4 },
        quote: { amountFrom: 1, amountReceived: 10 },
        error: null,
      },
    ],
    'score',
    'send'
  )
  assert.deepEqual(
    sorted.map((item) => item.serviceSlug),
    ['high', 'low']
  )
})

test('sortSwapResults sorts by kyc ascending with rate fallback', () => {
  const sorted = sortSwapResults(
    [
      {
        serviceSlug: 'worse',
        service: { overallScore: 90, kycLevel: 3 },
        quote: { amountFrom: 1, amountReceived: 11 },
        error: null,
      },
      {
        serviceSlug: 'better',
        service: { overallScore: 70, kycLevel: 1 },
        quote: { amountFrom: 1, amountReceived: 10 },
        error: null,
      },
    ],
    'kyc',
    'send'
  )
  assert.deepEqual(
    sorted.map((item) => item.serviceSlug),
    ['better', 'worse']
  )
})

test('findBestRateServiceSlug returns best receive amount after non-rate sorting', () => {
  const sorted = sortSwapResults(
    [
      {
        serviceSlug: 'highest-score',
        service: { overallScore: 90, kycLevel: 1 },
        quote: { amountFrom: 1, amountReceived: 9 },
        error: null,
      },
      {
        serviceSlug: 'best-rate',
        service: { overallScore: 60, kycLevel: 2 },
        quote: { amountFrom: 1, amountReceived: 10 },
        error: null,
      },
    ],
    'score',
    'send'
  )

  assert.deepEqual(
    sorted.map((item) => item.serviceSlug),
    ['highest-score', 'best-rate']
  )
  assert.equal(findBestRateServiceSlug(sorted, 'send'), 'best-rate')
})

test('findBestRateServiceSlug never picks an OTC chat quote', () => {
  const otcTrader = {
    serviceSlug: 'otc-trader',
    service: null,
    quote: { amountFrom: 1, amountReceived: 11, otcChat: true },
    error: null,
  }
  const instant = {
    serviceSlug: 'instant',
    service: null,
    quote: { amountFrom: 1, amountReceived: 10, otcChat: false },
    error: null,
  }

  assert.equal(findBestRateServiceSlug([otcTrader, instant], 'send'), 'instant')
  assert.equal(findBestRateServiceSlug([otcTrader], 'send'), null)
})

test('findOtherAmountOptions lists exchanges with known limits, closest first', () => {
  const service = (name: string) => ({ name, imageUrl: null })
  const options = findOtherAmountOptions([
    {
      serviceSlug: 'octoswap',
      service: service('OctoSwap'),
      error: { kind: 'amount-too-low', limit: 0.115 },
    },
    { serviceSlug: 'quickex', service: service('Quickex'), error: { kind: 'amount-too-low', limit: 0.0164 } },
    { serviceSlug: 'etz-swap', service: service('ETZ Swap'), error: { kind: 'amount-too-high', limit: 8.2 } },
    {
      serviceSlug: 'unknown-limit',
      service: service('Unknown'),
      error: { kind: 'amount-too-low', limit: null },
    },
    {
      serviceSlug: 'unsupported',
      service: service('Unsupported'),
      error: { kind: 'pair-unsupported', limit: null },
    },
    { serviceSlug: 'unlisted', service: null, error: { kind: 'amount-too-low', limit: 1 } },
    { serviceSlug: 'quoted', service: service('Quoted'), error: null },
  ])

  assert.deepEqual(
    options.map((option) => option.serviceSlug),
    ['quickex', 'octoswap', 'etz-swap']
  )
})

test('makeAlignedAmountFormatter pads every amount to the same decimals', () => {
  const format = makeAlignedAmountFormatter([1.20807514, 1.2008428, 1.18])
  assert.deepEqual([1.20807514, 1.2008428, 1.18].map(format), ['1.20807514', '1.20084280', '1.18000000'])
})

test('formatSwapPercent signs the value and never shows a negative zero', () => {
  assert.equal(formatSwapPercent(1.234), '+1.23%')
  assert.equal(formatSwapPercent(-0.4), '−0.40%')
  assert.equal(formatSwapPercent(-0.001), '0.00%')
})

test('deriveMarketRate recovers the market rate from a quote', () => {
  assert.equal(deriveMarketRate({ amountFrom: 1, amountReceived: 99, marketSpreadPercent: 1 }), 100)
  assert.equal(deriveMarketRate({ amountFrom: 2, amountReceived: 198, marketSpreadPercent: 1 }), 100)
  assert.equal(deriveMarketRate({ amountFrom: 1, amountReceived: 99, marketSpreadPercent: null }), null)
  assert.equal(deriveMarketRate({ amountFrom: 1, amountReceived: 99, marketSpreadPercent: 100 }), null)
  assert.equal(deriveMarketRate({ amountFrom: 0, amountReceived: 99, marketSpreadPercent: 1 }), null)
})

test('marketAmountFor converts the typed amount at the market rate', () => {
  assert.equal(marketAmountFor(0.01, 'send', 120), 1.2)
  assert.equal(marketAmountFor(1.2, 'receive', 120), 0.01)
})

test('findMarketRate uses the best fresh quote that knows its spread', () => {
  const result = (
    serviceSlug: string,
    amountReceived: number,
    marketSpreadPercent: number | null,
    stale = false
  ) => ({
    serviceSlug,
    service: null,
    quote: { amountFrom: 1, amountReceived, exchangeRate: amountReceived, marketSpreadPercent, stale },
    error: null,
  })
  const results = [result('fresh', 98, 2), result('stale-best', 100, 1, true), result('no-spread', 99, null)]
  assert.equal(findMarketRate(results, 'send'), 100)
  assert.equal(findMarketRate([result('stale', 100, 1, true)], 'send'), null)
})

test('compareSwapAmounts calls a tie the same, not more', () => {
  assert.equal(
    compareSwapAmounts(1, 1, 'send', 'best').description,
    'You receive the same as with the best quote'
  )
})

test('compareSwapAmounts signs the label as the change in the amount on screen', () => {
  const receivedLess = compareSwapAmounts(0.99, 1, 'send', 'market')
  assert.equal(receivedLess.label, '−1.00%')
  assert.equal(receivedLess.shortfall.toFixed(2), '1.00')
  assert.equal(receivedLess.description, 'You receive 1.00% less than at the market rate')

  const sentMore = compareSwapAmounts(1.01, 1, 'receive', 'best')
  assert.equal(sentMore.label, '+1.00%')
  assert.equal(sentMore.shortfall.toFixed(2), '1.00')
  assert.equal(sentMore.description, 'You send 1.00% more than with the best quote')
})

test('splitSharedPrefix keeps the digits that differ from the reference', () => {
  assert.deepEqual(splitSharedPrefix('1.15998309', '1.16174632'), { shared: '1.1', distinct: '5998309' })
  assert.deepEqual(splitSharedPrefix('1.16174632', '1.16174632'), { shared: '1.16174632', distinct: '' })
})

test('splitSharedPrefix shares nothing between amounts of different lengths', () => {
  assert.deepEqual(splitSharedPrefix('99.50', '100.20'), { shared: '', distinct: '99.50' })
})

const guaranteedQuote = {
  orangefrenGuarantee: 0.005,
  amountFrom: 0.01,
  amountReceived: 1.2,
  currencyFrom: 'btc',
  currencyTo: 'xmr',
}

test('describeGuaranteeCoverage reports the covered share of a BTC swap', () => {
  assert.equal(describeGuaranteeCoverage(guaranteedQuote)?.percent, 50)
  assert.equal(describeGuaranteeCoverage({ ...guaranteedQuote, orangefrenGuarantee: 1 })?.percent, 100)
})

test('describeGuaranteeCoverage has no share for a pair without BTC', () => {
  assert.equal(describeGuaranteeCoverage({ ...guaranteedQuote, currencyFrom: 'eth' })?.percent, null)
})

test('describeGuaranteeCoverage is null without a guarantee', () => {
  assert.equal(describeGuaranteeCoverage({ ...guaranteedQuote, orangefrenGuarantee: null }), null)
  assert.equal(describeGuaranteeCoverage({ ...guaranteedQuote, orangefrenGuarantee: 0 }), null)
})
