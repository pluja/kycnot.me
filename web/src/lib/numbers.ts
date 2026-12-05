import { round } from 'lodash-es'

export function parseIntWithFallback<F = null>(value: unknown, fallback: F = null as F) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return fallback
  return parsed
}

/**
 * Interpolates a value between a start and end value.
 * @param value - The value to interpolate.
 * @param start - The start value.
 * @param end - The end value.
 * @returns The interpolated value.
 */
export function interpolate(value: number, start: number, end: number) {
  return start + (end - start) * value
}

const numberFormats = new Map<string, Intl.NumberFormat>()

// numberFormatFor keeps one formatter per option set, since toLocaleString builds a new Intl.NumberFormat on every
// call. The option sets all come from code, so the map stays small.
function numberFormatFor(options: Intl.NumberFormatOptions) {
  const key = JSON.stringify(options)
  const existing = numberFormats.get(key)
  if (existing) return existing
  const format = new Intl.NumberFormat(undefined, options)
  numberFormats.set(key, format)
  return format
}

export const formatCount = (count: number) => numberFormatFor({}).format(count)

export type FormatNumberOptions = Intl.NumberFormatOptions & {
  roundDigits?: number
  showSign?: boolean
  removeTrailingZeros?: boolean
}

export function formatNumber(
  value: number,
  { roundDigits = 0, showSign = true, removeTrailingZeros = true, ...formatOptions }: FormatNumberOptions = {}
) {
  const rounded = round(value, roundDigits)
  const formatted = numberFormatFor(formatOptions).format(rounded)
  const withoutTrailingZeros = removeTrailingZeros ? formatted.replace(/\.0+$/, '') : formatted
  const withSign = showSign && value > 0 ? `+${withoutTrailingZeros}` : withoutTrailingZeros
  return withSign
}
