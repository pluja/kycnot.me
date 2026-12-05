import assert from 'node:assert/strict'
import { test } from 'node:test'

import { round } from 'lodash-es'

import { formatCount, formatNumber, type FormatNumberOptions } from './numbers'

void test('formatNumber gives the same text as toLocaleString for every option set', () => {
  const cases: [number, FormatNumberOptions][] = [
    [1.234, { roundDigits: 2 }],
    [-3, {}],
    [0, {}],
    [1234567.5, { roundDigits: 1 }],
    [2.5, { showSign: false }],
    [1500.75, { maximumFractionDigits: 0 }],
    [0.125, { style: 'percent', roundDigits: 3 }],
    [12.5, { minimumFractionDigits: 2, removeTrailingZeros: false }],
    [1.234, { roundDigits: 2 }],
  ]
  for (const [
    value,
    { roundDigits = 0, showSign = true, removeTrailingZeros = true, ...intlOptions },
  ] of cases) {
    const localized = round(value, roundDigits).toLocaleString(undefined, intlOptions)
    const trimmed = removeTrailingZeros ? localized.replace(/\.0+$/, '') : localized
    const expected = showSign && value > 0 ? `+${trimmed}` : trimmed
    assert.equal(
      formatNumber(value, { roundDigits, showSign, removeTrailingZeros, ...intlOptions }),
      expected
    )
  }
})

void test('formatCount gives the same text as toLocaleString', () => {
  for (const count of [0, 1, 999, 1000, 1234567, -42]) {
    assert.equal(formatCount(count), count.toLocaleString())
  }
})
