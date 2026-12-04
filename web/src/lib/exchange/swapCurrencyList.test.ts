import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildCurrencyListTemplates,
  currencyIconId,
  fillCurrencyListOptions,
  getCurrencyListTemplates,
  type CurrencyListInput,
} from './swapCurrencyList'
import { buildSwapUrl } from './swapUrls'

import type { SwapCurrencies, SwapOption } from './swapCurrencies'

const option = (value: string, extra: Partial<SwapOption> = {}): SwapOption => {
  const [code = '', network = ''] = value.split('@')
  return {
    value,
    code: code.toUpperCase(),
    network: network.toUpperCase(),
    name: code.toUpperCase(),
    icon: '',
    popular: false,
    ...extra,
  }
}

const popular = [
  option('btc', { name: 'Bitcoin', icon: 'cryptocurrency:btc', popular: true }),
  option('usdt@trc20', { name: 'Tether', icon: 'cryptocurrency:usdt', popular: true }),
]
const other = [option('fartcoin@sol'), option('weird', { name: 'A <b>"coin"</b> & co' })]

const unescape = (html: string) =>
  html
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

const linksIn = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<a href="([^"]*)"[^>]*data-swap-option-value="([^"]*)"/g)].map(
      ([, href = '', value = '']) => [unescape(value), unescape(href)]
    )
  )

const inputs: CurrencyListInput[] = [
  { from: 'btc', to: 'xmr', sendAmount: 0.01 },
  { from: 'usdt@trc20', to: 'btc', receiveAmount: 250.5, sortBy: 'kyc', approvedOnly: true },
  { from: 'xmr', to: 'eth', sortBy: 'rate' },
]

void test('filled links match buildSwapUrl for every option, side and input', () => {
  const templates = buildCurrencyListTemplates({ popular, other })
  for (const input of inputs) {
    for (const group of ['popular', 'other'] as const) {
      const fromLinks = linksIn(fillCurrencyListOptions(templates.from[group], 'from', input.from, input))
      const toLinks = linksIn(fillCurrencyListOptions(templates.to[group], 'to', input.to, input))
      for (const { value } of group === 'popular' ? popular : other) {
        assert.equal(fromLinks[value], buildSwapUrl(value, input.to, input))
        assert.equal(toLinks[value], buildSwapUrl(input.from, value, input))
      }
    }
  }
})

void test('only the selected option is marked current, and no placeholder is left', () => {
  const templates = buildCurrencyListTemplates({ popular, other })
  const input: CurrencyListInput = { from: 'usdt@trc20', to: 'btc', receiveAmount: 250.5 }
  const html = fillCurrencyListOptions(templates.from.popular, 'from', 'usdt@trc20', input)
  assert.equal(html.match(/aria-current="true"/g)?.length, 1)
  assert.match(html, /aria-current="true" data-swap-option-value="usdt@trc20"/)
  assert.doesNotMatch(html, /<swap-href/)
  assert.doesNotMatch(fillCurrencyListOptions(templates.to.other, 'to', 'btc', input), /aria-current/)
})

void test('option text and attributes are escaped', () => {
  const html = buildCurrencyListTemplates({ popular, other }).from.other
  assert.match(html, /A &lt;b&gt;&quot;coin&quot;&lt;\/b&gt; &amp; co/)
  assert.doesNotMatch(html, /<b>/)
})

void test('options point at a sprite symbol, with the fallback for coins without an icon', () => {
  const templates = buildCurrencyListTemplates({ popular, other })
  assert.match(templates.from.other, new RegExp(`<use href="#${currencyIconId('ri:coin-line')}">`))
  assert.equal(currencyIconId('cryptocurrency:btc'), 'swc-cryptocurrency-btc')
})

void test('templates are built once per currency list object', () => {
  const currencies: SwapCurrencies = {
    options: [...popular, ...other],
    popular,
    other,
    byValue: new Map(),
    degraded: false,
  }
  assert.equal(getCurrencyListTemplates(currencies), getCurrencyListTemplates(currencies))
  assert.notEqual(getCurrencyListTemplates(currencies), getCurrencyListTemplates({ ...currencies }))
})
