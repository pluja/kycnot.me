import { escapeHtmlAttribute } from '../serviceBadges'

import { FALLBACK_ICON } from './currencyMapping'
import { buildSwapUrl, type SwapAmountOpts } from './swapUrls'

import type { SwapCurrencies, SwapOption } from './swapCurrencies'

// The currency dropdowns hold hundreds of options each and are the bulk of every /swap render. Their HTML is
// built once per currency list and only the visitor-specific parts are filled in per request.

export type CurrencyListSide = 'from' | 'to'
export type CurrencyListInput = SwapAmountOpts & { from: string; to: string }

type GroupTemplates = { popular: string; other: string }
export type CurrencyListTemplates = { from: GroupTemplates; to: GroupTemplates }

// Placeholders hold the parts of each link that depend on the visitor's pair and amount. They start
// with "<", which escaped data can never contain, so only the template's own placeholders match.
const HREF_TAIL = '<swap-href-tail>'
const HREF_FROM = '<swap-href-from>'
const HREF_AMOUNTS = '<swap-href-amounts>'

export function currencyIconId(iconName: string): string {
  return `swc-${iconName.replace(/[^a-z0-9]+/gi, '-')}`
}

const templatesByCurrencies = new WeakMap<SwapCurrencies, CurrencyListTemplates>()

// getCurrencyListTemplates reuses the templates while getSwapCurrencies returns the same list object.
export function getCurrencyListTemplates(currencies: SwapCurrencies): CurrencyListTemplates {
  const cached = templatesByCurrencies.get(currencies)
  if (cached) return cached
  const templates = buildCurrencyListTemplates(currencies)
  templatesByCurrencies.set(currencies, templates)
  return templates
}

export function buildCurrencyListTemplates(
  currencies: Pick<SwapCurrencies, 'other' | 'popular'>
): CurrencyListTemplates {
  const renderGroups = (side: CurrencyListSide): GroupTemplates => ({
    popular: currencies.popular.map((option) => renderOption(option, side, 'popular')).join(''),
    other: currencies.other.map((option) => renderOption(option, side, 'other')).join(''),
  })
  return { from: renderGroups('from'), to: renderGroups('to') }
}

// fillCurrencyListOptions gives one group's options their links for this visitor and marks the selected
// one. The links match buildSwapUrl, so a visitor without JS keeps their pair and amount when picking.
export function fillCurrencyListOptions(
  template: string,
  side: CurrencyListSide,
  selected: string,
  input: CurrencyListInput
): string {
  const fromParam = pairParam('from', input.from)
  const toParam = pairParam('to', input.to)
  const url = buildSwapUrl(input.from, input.to, input)
  const prefix = `/swap?${fromParam}&${toParam}`
  if (!url.startsWith(prefix)) {
    throw new Error(`buildSwapUrl no longer starts with the pair: ${url}`)
  }
  const amounts = escapeHtmlAttribute(url.slice(prefix.length))

  const linked =
    side === 'from'
      ? template.replaceAll(HREF_TAIL, () => `${escapeHtmlAttribute(`&${toParam}`)}${amounts}`)
      : template
          .replaceAll(HREF_FROM, () => escapeHtmlAttribute(`${fromParam}&`))
          .replaceAll(HREF_AMOUNTS, () => amounts)

  const selectedMarker = `data-swap-option-value="${escapeHtmlAttribute(selected)}"`
  return linked.replace(selectedMarker, () => `aria-current="true" ${selectedMarker}`)
}

function renderOption(option: SwapOption, side: CurrencyListSide, group: 'other' | 'popular'): string {
  const baseName = option.name && option.name !== option.code ? option.name : option.code
  const displayName = option.network ? `${baseName} (${option.network})` : baseName
  const searchText = [option.code, option.name, option.network].filter(Boolean).join(' ').toLowerCase()
  const href =
    side === 'from'
      ? `${escapeHtmlAttribute(`/swap?${pairParam('from', option.value)}`)}${HREF_TAIL}`
      : `/swap?${HREF_FROM}${escapeHtmlAttribute(pairParam('to', option.value))}${HREF_AMOUNTS}`

  return (
    `<a href="${href}" rel="nofollow" data-swap-select-option` +
    ` data-swap-option-value="${escapeHtmlAttribute(option.value)}"` +
    ` data-swap-option-code="${escapeHtmlAttribute(option.code)}"` +
    ` data-swap-option-network="${escapeHtmlAttribute(option.network)}"` +
    ` data-group="${group}" data-search-text="${escapeHtmlAttribute(searchText)}" class="swap-option">` +
    '<svg width="1em" height="1em" class="size-5 shrink-0" aria-hidden="true">' +
    `<use href="#${currencyIconId(iconOf(option))}"></use></svg>` +
    '<span class="min-w-0 flex-1 truncate">' +
    `<span class="font-title text-sm font-bold text-white">${escapeHtmlAttribute(option.code)}</span> ` +
    `<span class="ml-1.5 text-xs text-day-400">${escapeHtmlAttribute(displayName)}</span>` +
    '</span></a>'
  )
}

function iconOf(option: SwapOption): string {
  return option.icon || FALLBACK_ICON
}

function pairParam(name: CurrencyListSide, value: string): string {
  return new URLSearchParams({ [name]: value }).toString()
}
