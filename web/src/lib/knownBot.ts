// Browsers never send these: a "Name-bot/1.0" product token, a crawler word, the
// "+https://..." contact link crawlers add, or a plain HTTP library's name.
const KNOWN_BOT_PATTERN =
  /bot\/|crawl|spider|slurp|googleother|google-inspectiontool|headlesschrome|lighthouse|facebookexternalhit|\+https?:\/\/|^(?:curl|wget|python-requests|python-urllib|go-http-client|axios|node-fetch|okhttp)\b/i

export function isKnownBot(userAgent: string | null) {
  if (!userAgent) return true
  return KNOWN_BOT_PATTERN.test(userAgent)
}
