/* eslint-disable @typescript-eslint/no-floating-promises */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  findBestRateServiceSlug,
  findLeastKycServiceSlugs,
  formatAlignedSwapAmounts,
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

const makeResult = (serviceSlug: string, overallScore: number, kycLevel: number, amountReceived: number) => ({
  serviceSlug,
  service: { overallScore, kycLevel },
  quote: { amountFrom: 1, amountReceived },
  error: null,
})

test('findLeastKycServiceSlugs keeps the best-scored provider at the lowest level', () => {
  const unavailable = {
    serviceSlug: 'down',
    service: { overallScore: 99, kycLevel: 0 },
    quote: null,
    error: 'x',
  }
  const slugs = findLeastKycServiceSlugs([
    makeResult('shotgun', 90, 3, 10),
    makeResult('never-low', 60, 1, 9),
    makeResult('never-high', 80, 1, 8),
    unavailable,
  ])
  assert.deepEqual([...slugs], ['never-high'])
})

test('findLeastKycServiceSlugs marks every provider tied on level and score', () => {
  const slugs = findLeastKycServiceSlugs([
    makeResult('a', 80, 1, 10),
    makeResult('b', 80, 1, 9),
    makeResult('c', 90, 3, 8),
  ])
  assert.deepEqual([...slugs], ['a', 'b'])
})

test('findLeastKycServiceSlugs is empty when every provider shares a level', () => {
  assert.equal(findLeastKycServiceSlugs([makeResult('a', 50, 2, 10), makeResult('b', 60, 2, 9)]).size, 0)
})

test('formatAlignedSwapAmounts pads every amount to the same decimals', () => {
  const rows = formatAlignedSwapAmounts([1.20807514, 1.2008428, 1.18], (amount) => amount)
  assert.deepEqual(
    rows.map((row) => row.amount),
    ['1.20807514', '1.20084280', '1.18000000']
  )
})
