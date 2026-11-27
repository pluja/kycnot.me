import { max, subDays, subHours } from 'date-fns'

import type { Prisma, SiteFront, SiteTorAccess } from '@prisma/client'

export const UPTIME_WINDOW_DAYS = 90
// Mirrors STILL_DOWN_AFTER_DAYS in pyworker/pyworker/tasks/site_monitor.py.
export const SITE_STILL_DOWN_DAYS = 14

// A status this old says the monitor stopped, not how the site is doing.
const STALE_AFTER_HOURS = 6

export const freshSince = (now: Date) => subHours(now, STALE_AFTER_HOURS)

export const siteFrontNames = { CLOUDFLARE: 'Cloudflare', DDOS_GUARD: 'DDoS-Guard' } satisfies Record<
  SiteFront,
  string
>

export const siteFrontAttributeSlug = (front: SiteFront) => `behind-${siteFrontNames[front].toLowerCase()}`

const dayKey = (date: Date) => date.toISOString().slice(0, 10)

// siteStatusSelect is a factory because the uptime window ends today.
export function siteStatusSelect(now: Date) {
  return {
    url: true,
    network: true,
    status: true,
    statusSince: true,
    lastCheckedAt: true,
    front: true,
    torAccess: true,
    days: {
      select: { day: true, checks: true, failures: true },
      where: { day: { gte: subDays(now, UPTIME_WINDOW_DAYS) } },
    },
  } as const satisfies Prisma.ServiceSiteSelect
}

export type MonitoredSite = Prisma.ServiceSiteGetPayload<{ select: ReturnType<typeof siteStatusSelect> }>
type SiteDay = MonitoredSite['days'][number]

export type UptimeLevel = 'degraded' | 'down' | 'none' | 'up'

export type UptimeCell = { day: string; checks: number; failures: number; level: UptimeLevel }

function uptimeLevel(checks: number, failures: number): UptimeLevel {
  if (checks === 0) return 'none'
  if (failures === 0) return 'up'
  return failures * 2 > checks ? 'down' : 'degraded'
}

// uptimeCells returns one cell per UTC day, oldest first, with empty cells for days nothing was checked.
export function uptimeCells(days: SiteDay[], now: Date): UptimeCell[] {
  const byDay = new Map(days.map((day) => [dayKey(day.day), day]))
  return Array.from({ length: UPTIME_WINDOW_DAYS }, (_, index) => {
    const day = dayKey(subDays(now, UPTIME_WINDOW_DAYS - 1 - index))
    const { checks, failures } = byDay.get(day) ?? { checks: 0, failures: 0 }
    return { day, checks, failures, level: uptimeLevel(checks, failures) }
  })
}

// uptimePercent is null until something was checked, so a new site never reads as 0% or 100%.
export function uptimePercent(cells: Pick<UptimeCell, 'checks' | 'failures'>[]): number | null {
  const checks = cells.reduce((sum, cell) => sum + cell.checks, 0)
  if (checks === 0) return null
  const failures = cells.reduce((sum, cell) => sum + cell.failures, 0)
  return ((checks - failures) / checks) * 100
}

// formatUptime rounds down, so one failed check never shows as 100%.
export function formatUptime(percent: number): string {
  if (percent === 100) return '100%'
  return `${(Math.floor(percent * 100) / 100).toFixed(2)}%`
}

export type ServiceReach =
  | { state: 'down'; since: Date | null }
  | { state: 'partial'; downCount: number; checkedCount: number }
  | { state: 'unknown' }
  | { state: 'up' }

type SiteCheck = Pick<MonitoredSite, 'lastCheckedAt' | 'status' | 'statusSince'>

export const isFreshlyChecked = (site: Pick<SiteCheck, 'lastCheckedAt' | 'status'>, now: Date) =>
  site.status !== 'UNKNOWN' && site.lastCheckedAt !== null && site.lastCheckedAt >= freshSince(now)

export const isNotResponding = (site: Pick<SiteCheck, 'lastCheckedAt' | 'status'>, now: Date) =>
  site.status === 'DOWN' && isFreshlyChecked(site, now)

// serviceReach says whether the service can be reached at any address we checked lately.
export function serviceReach(sites: SiteCheck[], now: Date): ServiceReach {
  const checked = sites.filter((site) => isFreshlyChecked(site, now))
  const down = checked.filter((site) => site.status === 'DOWN')
  if (checked.length === 0) return { state: 'unknown' }
  if (down.length === 0) return { state: 'up' }
  if (down.length < checked.length) {
    return { state: 'partial', downCount: down.length, checkedCount: checked.length }
  }
  const sinceDates = down.flatMap((site) => (site.statusSince ? [site.statusSince] : []))
  return { state: 'down', since: sinceDates.length > 0 ? max(sinceDates) : null }
}

const clearnetSites = <T extends Pick<MonitoredSite, 'network'>>(sites: T[]) =>
  sites.filter((site) => site.network === 'CLEARNET')

export function siteFronts(sites: Pick<MonitoredSite, 'front' | 'network'>[]): SiteFront[] {
  return [...new Set(clearnetSites(sites).flatMap((site) => (site.front ? [site.front] : [])))]
}

const TOR_ACCESS_BEST_FIRST: SiteTorAccess[] = ['OPEN', 'CHALLENGE', 'BLOCKED']

// bestTorAccess is how the most Tor-friendly clearnet address treats Tor visitors: one open door is enough.
export function bestTorAccess(sites: Pick<MonitoredSite, 'network' | 'torAccess'>[]): SiteTorAccess | null {
  const seen = clearnetSites(sites).map((site) => site.torAccess)
  return TOR_ACCESS_BEST_FIRST.find((access) => seen.includes(access)) ?? null
}
