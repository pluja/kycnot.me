// Pure /swap page helpers. Split from swapPageInfo.ts so node:test can import
// them without pulling in astro:env/client.

import { fitPageTitle } from '../pageTitle'

import { currencyDisplayMetadata, FALLBACK_ICON } from './currencyMapping'
import { buildSwapUrl } from './swapUrls'

import type { OgImagePublicTemplateWithProps } from '../ogImageProps'

export type SwapPair = { from: string; to: string }
export type FaqGroup = 'before' | 'guarantee' | 'help'
export type FaqItem = { id?: string; group: FaqGroup; q: string; a: string }
export const SWAP_FAQ_GUARANTEE_ID = 'swap-faq-guarantee'

// Public pair surface. Sitemap + canonical URLs derive from this exact set so
// page behaviour is stable regardless of aggregator health.
export const POPULAR_SWAP_PAIRS: readonly SwapPair[] = [
  { from: 'btc', to: 'xmr' },
  { from: 'xmr', to: 'btc' },
  { from: 'btc', to: 'eth' },
  { from: 'eth', to: 'btc' },
  { from: 'btc', to: 'ltc' },
  { from: 'ltc', to: 'btc' },
  { from: 'xmr', to: 'ltc' },
  { from: 'ltc', to: 'xmr' },
  { from: 'xmr', to: 'eth' },
  { from: 'eth', to: 'xmr' },
  { from: 'eth', to: 'ltc' },
  { from: 'btc', to: 'usdt@trc20' },
  { from: 'usdt@trc20', to: 'btc' },
  { from: 'btc', to: 'usdt@erc20' },
  { from: 'btc', to: 'usdc@erc20' },
  { from: 'eth', to: 'usdt@erc20' },
  { from: 'usdt@trc20', to: 'xmr' },
  { from: 'xmr', to: 'usdt@trc20' },
  { from: 'usdc@erc20', to: 'xmr' },
]

// Above-the-fold chip shortlist; must be a subset of POPULAR_SWAP_PAIRS.
export const SWAP_CHIPS_PAIRS: readonly SwapPair[] = [
  { from: 'btc', to: 'xmr' },
  { from: 'xmr', to: 'btc' },
  { from: 'btc', to: 'eth' },
  { from: 'eth', to: 'btc' },
  { from: 'btc', to: 'ltc' },
  { from: 'ltc', to: 'xmr' },
]

const POPULAR_SWAP_PAIRS_SET = new Set(POPULAR_SWAP_PAIRS.map((p) => `${p.from}|${p.to}`))

export type LabelParts = { code: string; network: string; name: string; icon: string }

// Only slugs with a network suffix live here; bare assets fall through to
// currencyDisplayMetadata via lookupLabel to avoid duplicating that data.
export const NETWORK_LABELS: Record<string, LabelParts> = {
  'usdt@trc20': { code: 'USDT', network: 'TRC20', name: 'Tether', icon: 'cryptocurrency:usdt' },
  'usdt@erc20': { code: 'USDT', network: 'ERC20', name: 'Tether', icon: 'cryptocurrency:usdt' },
  'usdt@bep20': { code: 'USDT', network: 'BEP20', name: 'Tether', icon: 'cryptocurrency:usdt' },
  'usdc@erc20': { code: 'USDC', network: 'ERC20', name: 'USD Coin', icon: 'cryptocurrency:usdc' },
  'usdc@bep20': { code: 'USDC', network: 'BEP20', name: 'USD Coin', icon: 'cryptocurrency:usdc' },
}

export function lookupLabel(slug: string): LabelParts {
  const networked = NETWORK_LABELS[slug]
  if (networked) return networked
  const upper = slug.toUpperCase()
  const meta = currencyDisplayMetadata[upper]
  if (meta) {
    return { code: upper, network: '', name: meta.name, icon: meta.icon }
  }
  const [code = slug, network = ''] = slug.split('@')
  return {
    code: code.toUpperCase(),
    network: network.toUpperCase(),
    name: code.toUpperCase(),
    icon: FALLBACK_ICON,
  }
}

/** Code-forward label for chips + OG headline, e.g. `USDT (TRC20)`. */
export function formatCurrencyLabel(slug: string): string {
  const { code, network } = lookupLabel(slug)
  return network ? `${code} (${network})` : code
}

/** Prose-style name for titles + descriptions, e.g. `Tether (TRC20)`. */
export function formatCurrencyHumanName(slug: string): string {
  const { name, network } = lookupLabel(slug)
  return network ? `${name} (${network})` : name
}

// hasUnknownSwapCurrency lets the page 404 a coin the aggregator does not list instead of rendering a default
// pair, so crawlers walking made-up pairs get a cheap response.
export function hasUnknownSwapCurrency(
  searchParams: URLSearchParams,
  knownValues: ReadonlyMap<string, unknown>
): boolean {
  return (['from', 'to'] as const).some((name) => {
    const value = searchParams.get(name)
    return value !== null && !knownValues.has(value.toLowerCase())
  })
}

// Null for anything off the curated indexable surface so the page canonicalises
// back to /swap instead of a long tail of junk URLs.
export function resolveSwapPair(searchParams: URLSearchParams): SwapPair | null {
  const rawFrom = searchParams.get('from')?.toLowerCase()
  const rawTo = searchParams.get('to')?.toLowerCase()
  if (!rawFrom || !rawTo) return null
  if (rawFrom === rawTo) return null
  if (!POPULAR_SWAP_PAIRS_SET.has(`${rawFrom}|${rawTo}`)) return null
  return { from: rawFrom, to: rawTo }
}

export function buildCanonical(pair: SwapPair | null): string {
  if (!pair) return '/swap'
  return buildSwapUrl(pair.from, pair.to)
}

// buildTitle uses tickers because that is how people search for a swap ("btc to xmr").
export function buildTitle(pair: SwapPair | null): string {
  if (!pair) return 'No-KYC Crypto Swaps: Compare Live Exchange Rates'
  const base = `Swap ${formatCurrencyLabel(pair.from)} to ${formatCurrencyLabel(pair.to)} Without KYC`
  return fitPageTitle([`${base}: Compare Live Rates`, `${base}: Live Rates`, base])
}

export function buildDescription(pair: SwapPair | null, exchangeCount: number): string {
  const exchanges = exchangeCount > 0 ? `${String(exchangeCount)} no-KYC exchanges` : 'no-KYC exchanges'
  if (!pair) {
    return `Compare live crypto swap rates from ${exchanges}. See each provider's KYC policy, trust score and user reports before you swap Bitcoin, Monero and more.`
  }
  const fromName = formatCurrencyHumanName(pair.from)
  const toName = formatCurrencyHumanName(pair.to)
  return `Compare live ${fromName} to ${toName} rates from ${exchanges}. See each provider's KYC policy, trust score and user reports before you swap.`
}

export function findRelatedSwapPairs(pair: SwapPair, limit: number): SwapPair[] {
  const sharesCoin = (candidate: SwapPair) =>
    [candidate.from, candidate.to].some((slug) => slug === pair.from || slug === pair.to)
  const isCurrent = (candidate: SwapPair) => candidate.from === pair.from && candidate.to === pair.to
  const isReverse = (candidate: SwapPair) => candidate.from === pair.to && candidate.to === pair.from
  const related = POPULAR_SWAP_PAIRS.filter((candidate) => sharesCoin(candidate) && !isCurrent(candidate))
  return [...related.filter(isReverse), ...related.filter((candidate) => !isReverse(candidate))].slice(
    0,
    limit
  )
}

// pickPopularPairs only reorders curated pairs: click counts come from unauthenticated /go/ links,
// so they must not be able to put arbitrary pairs on the page. The shortlist fills any gap.
export function pickPopularPairs(
  mostSwapped: readonly SwapPair[],
  isKnownCurrency: (value: string) => boolean,
  limit: number
): SwapPair[] {
  const picked = new Map<string, SwapPair>()
  for (const pair of [...mostSwapped, ...SWAP_CHIPS_PAIRS]) {
    if (picked.size === limit) break
    const key = `${pair.from}|${pair.to}`
    if (!POPULAR_SWAP_PAIRS_SET.has(key) || !isKnownCurrency(pair.from) || !isKnownCurrency(pair.to)) continue
    picked.set(key, pair)
  }
  return [...picked.values()]
}

export function buildOgImageProps(pair: SwapPair | null) {
  if (!pair) {
    return {
      template: 'generic',
      title: 'Compare Swap Rates',
      description: 'KYC-free exchange rate comparison across every major provider.',
    } satisfies OgImagePublicTemplateWithProps
  }
  return {
    template: 'generic',
    title: `${formatCurrencyLabel(pair.from)} → ${formatCurrencyLabel(pair.to)}`,
    description: `Compare ${formatCurrencyHumanName(pair.from)} → ${formatCurrencyHumanName(pair.to)} rates from KYC-free exchanges.`,
    icon: lookupLabel(pair.from).icon,
  } satisfies OgImagePublicTemplateWithProps
}

export const FAQ_GROUPS: readonly { id: FaqGroup; title: string; summary: string }[] = [
  {
    id: 'before',
    title: 'Before you swap',
    summary: 'What KYC-free means and how we pick and rank providers.',
  },
  { id: 'guarantee', title: 'The guarantee', summary: 'What the shield on some providers covers, and when.' },
  {
    id: 'help',
    title: 'Help and privacy',
    summary: 'Who to contact, and what this page does and does not record.',
  },
]

// Shared by the visible accordion and the FAQPage JSON-LD.
export const FAQ_ITEMS: readonly FaqItem[] = [
  {
    group: 'before',
    q: 'What does KYC-free mean?',
    a: 'KYC (Know Your Customer) is the process where an exchange asks for identity verification before letting you trade. A KYC-free swap lets you exchange crypto without submitting personal documents. That does not mean a provider will accept every coin history without question. Some no-KYC services still refund coins or apply extra checks or fees under their own risk rules.',
  },
  {
    group: 'before',
    q: 'Is this tool non-custodial?',
    a: 'KYCnot.me itself never holds your funds. We compare rates across providers and link you directly to them. The underlying swap is executed by the provider you choose, so custodial behaviour depends on each one.',
  },
  {
    group: 'before',
    q: 'Do you charge fees for using the comparison?',
    a: "No. Using KYCnot.me is free. Some providers pay us a referral fee out of their margin, which doesn't change the rate you receive and helps us maintain this site.",
  },
  {
    group: 'before',
    q: 'Which is the best exchange for a given pair?',
    a: 'It depends on what matters most to you: the most coins for your money, the lowest chance of an ID check, or the most trusted provider. Quotes are sorted by best rate by default, and every one shows its KYC level, score and how far it is from the best quote and the market rate. Open **Details** on any quote for its KYC notes and what users report about it.',
  },
  {
    id: SWAP_FAQ_GUARANTEE_ID,
    group: 'guarantee',
    q: 'What is the guarantee shown on some providers?',
    a: 'Some providers are covered by a guarantee made possible through our partnership with [OrangeFren](/service/orangefren). On the results page, those providers show a shield, with how much of your swap is covered when the pair includes Bitcoin. It protects you against a covered exchange scamming you, that is, breaking its own stated policies to your detriment. It is **not** insurance for every bad outcome: anything the exchange’s own terms allow, such as an ID check under its KYC policy, is not covered.',
  },
  {
    group: 'guarantee',
    q: 'When am I eligible for the guarantee?',
    a: 'The guarantee only applies in strict cases. You must contact us within **4 weeks** of the swap being created and provide enough details for us to review what happened. If the outcome is consistent with the provider’s own stated rules, terms, policy details, KYC level, or warnings shown on KYCnot.me, the guarantee does not apply. This includes cases where a provider reserves the right to request KYC or SoF and actually asks you to complete that verification.',
  },
  {
    group: 'help',
    q: 'Who should I contact if there is a problem with my swap?',
    a: 'Please contact the support team of the provider you used first. KYCnot.me is a small project run by two people and we do not offer formal support for the swap services listed here. If there is a serious issue or the provider support team is unresponsive, you can contact us through [kycnot.me/about#contact](https://kycnot.me/about#contact) with the provider name and relevant details. We may try to help because we want users to be treated fairly, but we cannot promise direct support or resolution.',
  },
  {
    group: 'help',
    q: 'Does this website require JavaScript enabled?',
    a: 'No. All core features on KYCnot.me work with JavaScript disabled. Enabling JavaScript only adds convenience features and reduces full-page refreshes. All of our JavaScript code is open source, and we publish source maps so it is easier to inspect.',
  },
  {
    group: 'help',
    q: 'Do you track usage of the swap feature?',
    a: 'Only as anonymous aggregate counters. We record day-resolution totals like "12 quote fetches for BTC → XMR today" or "5 click-throughs to FixedFloat today" so we can see which exchanges and pairs are popular. We never store IP, browser, session, cookie, user id, or per-event timestamp. No JavaScript tracker is involved: outbound links pass through our `/go/` redirect to count clicks server-side, and the destination URL stays visible in the address bar. Our code is open source, so anyone can inspect exactly what we record and how.',
  },
]

export function faqAnswerToPlainText(markdown: string): string {
  return markdown.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replace(/[*_`~]/g, '')
}

// Module-load guard against slug typos: without this, a misspelt pair would
// silently ship as a generic sitemap URL and generic copy.
function assertCuratedSlugsHaveLabels(): void {
  const slugs = new Set<string>()
  for (const { from, to } of POPULAR_SWAP_PAIRS) {
    slugs.add(from)
    slugs.add(to)
  }
  for (const { from, to } of SWAP_CHIPS_PAIRS) {
    slugs.add(from)
    slugs.add(to)
  }
  const missing: string[] = []
  for (const slug of slugs) {
    if (slug in NETWORK_LABELS) continue
    if (currencyDisplayMetadata[slug.toUpperCase()]) continue
    missing.push(slug)
  }
  if (missing.length > 0) {
    throw new Error(
      `swapPageInfo: curated swap pair slugs have no label in NETWORK_LABELS or currencyDisplayMetadata: ${missing.join(', ')}`
    )
  }
}

assertCuratedSlugsHaveLabels()
