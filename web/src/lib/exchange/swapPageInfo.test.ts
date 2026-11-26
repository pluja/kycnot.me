/* eslint-disable @typescript-eslint/no-floating-promises */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MAX_PAGE_TITLE_LENGTH } from '../pageTitle'

import { CANONICAL_SUPPORTED_CURRENCIES } from './fixtures/canonicalSupportedCurrencies'
import {
  buildCanonical,
  buildDescription,
  buildTitle,
  findRelatedSwapPairs,
  formatCurrencyLabel,
  hasUnknownSwapCurrency,
  lookupLabel,
  pickPopularPairs,
  POPULAR_SWAP_PAIRS,
  resolveSwapPair,
  SWAP_CHIPS_PAIRS,
} from './swapPageInfoCore'

test('resolveSwapPair returns null for missing params', () => {
  assert.equal(resolveSwapPair(new URLSearchParams('')), null)
  assert.equal(resolveSwapPair(new URLSearchParams('from=btc')), null)
  assert.equal(resolveSwapPair(new URLSearchParams('to=xmr')), null)
})

test('resolveSwapPair returns null for self-pair', () => {
  assert.equal(resolveSwapPair(new URLSearchParams('from=btc&to=btc')), null)
})

test('resolveSwapPair returns null for uncurated pair', () => {
  assert.equal(resolveSwapPair(new URLSearchParams('from=foo&to=bar')), null)
})

test('resolveSwapPair lowercases and accepts curated pair', () => {
  const got = resolveSwapPair(new URLSearchParams('from=BTC&to=XMR'))
  assert.deepEqual(got, { from: 'btc', to: 'xmr' })
})

test('hasUnknownSwapCurrency flags coins missing from the list', () => {
  const known = new Map([
    ['btc', null],
    ['xmr', null],
    ['usdt@trc20', null],
  ])
  const check = (query: string) => hasUnknownSwapCurrency(new URLSearchParams(query), known)

  assert.equal(check(''), false)
  assert.equal(check('from=btc&to=xmr&sendAmount=0.01'), false)
  assert.equal(check('from=BTC&to=USDT@TRC20'), false)
  assert.equal(check('from=btc'), false)
  assert.equal(check('from=zzz&to=xmr'), true)
  assert.equal(check('from=btc&to=usdt'), true)
  assert.equal(check('from=&to=xmr'), true)
})

test('buildCanonical returns /swap for null pair', () => {
  assert.equal(buildCanonical(null), '/swap')
})

test('buildCanonical echoes the curated pair', () => {
  assert.equal(buildCanonical({ from: 'btc', to: 'xmr' }), '/swap?from=btc&to=xmr')
})

test('every POPULAR_SWAP_PAIRS slug resolves via lookupLabel', () => {
  for (const pair of POPULAR_SWAP_PAIRS) {
    for (const slug of [pair.from, pair.to]) {
      const label = lookupLabel(slug)
      assert.ok(label.code, `lookupLabel(${slug}) returned empty code`)
      assert.ok(label.name, `lookupLabel(${slug}) returned empty name`)
      assert.ok(formatCurrencyLabel(slug).length > 0, `formatCurrencyLabel(${slug}) produced empty string`)
    }
  }
})

test('every SWAP_CHIPS_PAIRS entry is in POPULAR_SWAP_PAIRS', () => {
  const popular = new Set(POPULAR_SWAP_PAIRS.map((p) => `${p.from}|${p.to}`))
  for (const pair of SWAP_CHIPS_PAIRS) {
    assert.ok(
      popular.has(`${pair.from}|${pair.to}`),
      `chip pair ${pair.from}->${pair.to} missing from POPULAR_SWAP_PAIRS`
    )
  }
})

test('every POPULAR_SWAP_PAIRS slug is supported by the aggregator (drift guard)', () => {
  const supported = new Set(CANONICAL_SUPPORTED_CURRENCIES)
  for (const pair of POPULAR_SWAP_PAIRS) {
    for (const slug of [pair.from, pair.to]) {
      assert.ok(
        supported.has(slug),
        `${slug} appears in POPULAR_SWAP_PAIRS but is not in the backend fallback currency list; update either the SEO pair list or web/src/lib/exchange/fixtures/canonicalSupportedCurrencies.ts`
      )
    }
  }
})

test('every swap page title fits in search results with the site name', () => {
  for (const pair of [null, ...POPULAR_SWAP_PAIRS]) {
    const title = buildTitle(pair)
    assert.ok(title.length <= MAX_PAGE_TITLE_LENGTH, `${title} is ${String(title.length)} characters`)
  }
  assert.equal(buildTitle({ from: 'btc', to: 'xmr' }), 'Swap BTC to XMR Without KYC: Compare Live Rates')
  assert.equal(
    buildTitle({ from: 'btc', to: 'usdt@trc20' }),
    'Swap BTC to USDT (TRC20) Without KYC: Live Rates'
  )
})

test('every swap page description is a full search snippet', () => {
  for (const pair of [null, ...POPULAR_SWAP_PAIRS]) {
    for (const exchangeCount of [0, 14]) {
      const length = buildDescription(pair, exchangeCount).length
      assert.ok(
        length >= 120 && length <= 160,
        `description for ${JSON.stringify(pair)} is ${String(length)}`
      )
    }
  }
  assert.match(buildDescription({ from: 'btc', to: 'xmr' }, 14), /from 14 no-KYC exchanges/)
  assert.doesNotMatch(buildDescription({ from: 'btc', to: 'xmr' }, 0), /\b0\b/)
})

test('findRelatedSwapPairs puts the reverse swap first and skips the current pair', () => {
  const related = findRelatedSwapPairs({ from: 'ltc', to: 'xmr' }, 4)
  assert.deepEqual(related[0], { from: 'xmr', to: 'ltc' })
  assert.equal(related.length, 4)
  for (const candidate of related) {
    assert.ok(!(candidate.from === 'ltc' && candidate.to === 'xmr'))
    assert.ok([candidate.from, candidate.to].some((slug) => slug === 'ltc' || slug === 'xmr'))
  }
})

test('pickPopularPairs orders curated pairs by swaps and ignores pairs outside the curated list', () => {
  const known = new Set(['btc', 'xmr', 'ltc', 'eth', 'sol'])
  const picked = pickPopularPairs(
    [
      { from: 'sol', to: 'xmr' },
      { from: 'ltc', to: 'xmr' },
      { from: 'eth', to: 'ltc' },
      { from: 'ltc', to: 'xmr' },
    ],
    (value) => known.has(value),
    3
  )
  assert.deepEqual(picked, [
    { from: 'ltc', to: 'xmr' },
    { from: 'eth', to: 'ltc' },
    { from: 'btc', to: 'xmr' },
  ])
})

test('pickPopularPairs skips pairs whose coins the page cannot quote', () => {
  const picked = pickPopularPairs([{ from: 'eth', to: 'ltc' }], (value) => value !== 'ltc', 2)
  assert.deepEqual(picked, [
    { from: 'btc', to: 'xmr' },
    { from: 'xmr', to: 'btc' },
  ])
})

test('pickPopularPairs falls back to the curated shortlist without click data', () => {
  assert.deepEqual(
    pickPopularPairs([], () => true, SWAP_CHIPS_PAIRS.length),
    [...SWAP_CHIPS_PAIRS]
  )
})
