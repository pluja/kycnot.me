// SWAP_QUOTE_GRID lays out one line of the quote list on wide containers. The header
// and every card read their tracks from --swap-quote-columns on the list, so the
// separate grids line up without sharing a parent.
export const SWAP_QUOTE_GRID =
  '@4xl:grid @4xl:grid-cols-(--swap-quote-columns) @4xl:items-center @4xl:gap-x-4 @4xl:px-4'

// Amounts use a monospace font, whose glyphs are 0.6em wide; the currency code beside
// them is small sans-serif text.
const AMOUNT_CHAR_REM = 0.6
const CODE_CHAR_REM = 0.5
const AMOUNT_CODE_GAP_REM = 0.375
// Wide enough for the "You receive" header.
const MIN_AMOUNT_REM = 5.5

// makeSwapQuoteColumns sizes the amount track to the longest amount, so the free space
// goes to the text columns instead of opening a gap before the right-aligned amounts.
export function makeSwapQuoteColumns({
  amountLength,
  codeLength,
  hasMarket,
}: {
  amountLength: number
  codeLength: number
  hasMarket: boolean
}): string {
  const amountRem = Math.max(
    MIN_AMOUNT_REM,
    amountLength * AMOUNT_CHAR_REM + AMOUNT_CODE_GAP_REM + codeLength * CODE_CHAR_REM
  )
  const tracks = [
    'minmax(0,1.15fr)', // provider
    '2.75rem', // score
    'minmax(0,1fr)', // KYC
    '5rem', // guarantee
    `${amountRem.toFixed(2)}rem`,
    '4rem', // vs best
    ...(hasMarket ? ['4.5rem'] : []), // vs market
    '10rem', // actions
  ]
  return tracks.join(' ')
}
