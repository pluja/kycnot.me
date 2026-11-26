export const SWAP_OOB_TARGETS =
  '#swap-page-heading,#swap-currency-from,#swap-currency-to,#swap-popular-pairs,#swap-flip,#swap-sort-state,#swap-approved-only-state,#swap-market-send,#swap-market-receive,#swap-pair-links,#swap-how-heading'

export const SWAP_RESULTS_TARGET = '#swap-results'

// defaultSendAmountFor starts BTC at 0.01 so the landing page doesn't quote a $1000 trade.
export function defaultSendAmountFor(currency: string): number {
  return currency === 'btc' ? 0.01 : 1
}

export type SwapAmountOpts = {
  sendAmount?: number
  receiveAmount?: number
  sortBy?: 'kyc' | 'rate' | 'score'
  approvedOnly?: boolean
}

/** sendAmount and receiveAmount are mutually exclusive; sendAmount wins if both are set. */
export function buildSwapUrl(from: string, to: string, opts: SwapAmountOpts = {}): string {
  const params = new URLSearchParams()
  params.set('from', from)
  params.set('to', to)
  if (opts.sendAmount !== undefined) {
    params.set('sendAmount', String(opts.sendAmount))
  } else if (opts.receiveAmount !== undefined) {
    params.set('receiveAmount', String(opts.receiveAmount))
  }
  if (opts.sortBy && opts.sortBy !== 'rate') {
    params.set('sortBy', opts.sortBy)
  }
  if (opts.approvedOnly) {
    params.set('approvedOnly', 'true')
  }
  return `/swap?${params.toString()}`
}
