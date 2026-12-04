import assert from 'node:assert/strict'
import { test } from 'node:test'

import { icons as cryptocurrencyIcons } from '@iconify-json/cryptocurrency'
import { icons as remixIcons } from '@iconify-json/ri'

import { currencyDisplayMetadata, FALLBACK_ICON } from './currencyMapping'
import { buildCurrencyListTemplates, currencyIconId } from './swapCurrencyList'
import { buildCurrencySprite, CURRENCY_ICON_NAMES } from './swapCurrencySprite'

import type { SwapOption } from './swapCurrencies'

const iconSets = { cryptocurrency: cryptocurrencyIcons, ri: remixIcons }

const symbolsIn = (sprite: string) =>
  new Map(
    [...sprite.matchAll(/<symbol id="([^"]+)" viewBox="([^"]+)">([\s\S]*?)<\/symbol>/g)].map((m) => [m[1], m])
  )

void test('the sprite draws every curated coin icon and the fallback', () => {
  const symbols = symbolsIn(buildCurrencySprite(iconSets))
  const expected = [...Object.values(currencyDisplayMetadata).map((meta) => meta.icon), FALLBACK_ICON]
  for (const iconName of expected) {
    const symbol = symbols.get(currencyIconId(iconName))
    assert.ok(symbol, `missing ${iconName}`)
    assert.match(symbol[2] ?? '', /^0 0 \d+ \d+$/)
    const [prefix = '', name = ''] = iconName.split(':')
    assert.equal(symbol[3], iconSets[prefix as keyof typeof iconSets].icons[name]?.body)
  }
  assert.equal(symbols.size, CURRENCY_ICON_NAMES.length)
})

void test('every icon the options point at is in the sprite', () => {
  const option = (value: string, icon: string): SwapOption => ({
    value,
    code: value.toUpperCase(),
    network: '',
    name: value,
    icon,
    popular: false,
  })
  const templates = buildCurrencyListTemplates({
    popular: Object.values(currencyDisplayMetadata).map((meta) => option(meta.name, meta.icon)),
    other: [option('unknowncoin', '')],
  })
  const symbols = symbolsIn(buildCurrencySprite(iconSets))
  const optionsHtml = templates.from.popular + templates.from.other
  const referenced = new Set(
    [...optionsHtml.matchAll(/<use href="#([^"]+)">/g)].map((match) => match[1] ?? '')
  )
  assert.ok(referenced.size > 1)
  for (const id of referenced) assert.ok(symbols.has(id), `no symbol for ${id}`)
})

void test('the sprite fails loudly when an icon is missing', () => {
  assert.throws(() => buildCurrencySprite({ ri: remixIcons }), /cryptocurrency:/)
})
