import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  bestTorAccess,
  formatUptime,
  isNotResponding,
  serviceReach,
  siteFronts,
  UPTIME_WINDOW_DAYS,
  uptimeCells,
  uptimePercent,
} from './siteStatus'

const now = new Date('2026-11-26T15:00:00Z')
const day = (date: string, checks: number, failures: number) => ({
  day: new Date(`${date}T00:00:00Z`),
  checks,
  failures,
})

void test('one cell per day, oldest first, ending today', () => {
  const cells = uptimeCells([day('2026-11-26', 90, 0), day('2026-11-25', 144, 10)], now)
  assert.equal(cells.length, UPTIME_WINDOW_DAYS)
  assert.equal(cells[0]?.day, '2026-08-29')
  assert.deepEqual(cells.at(-1), { day: '2026-11-26', checks: 90, failures: 0, level: 'up' })
  assert.deepEqual(cells.at(-2), { day: '2026-11-25', checks: 144, failures: 10, level: 'degraded' })
  assert.equal(cells.at(-3)?.level, 'none')
})

void test('a day is down only when most checks failed', () => {
  const [half, most] = uptimeCells([day('2026-11-25', 100, 50), day('2026-11-26', 100, 51)], now).slice(-2)
  assert.equal(half?.level, 'degraded')
  assert.equal(most?.level, 'down')
})

void test('uptime is unknown until something was checked, and never rounds up to 100%', () => {
  assert.equal(uptimePercent([]), null)
  assert.equal(uptimePercent([{ checks: 0, failures: 0 }]), null)
  assert.equal(uptimePercent([{ checks: 200, failures: 0 }]), 100)
  const almost = uptimePercent([{ checks: 100000, failures: 1 }])
  assert.ok(almost !== null)
  assert.equal(formatUptime(almost), '99.99%')
  assert.equal(formatUptime(100), '100%')
  assert.equal(formatUptime(98.5), '98.50%')
})

void test('an address is not responding only while a recent check says so', () => {
  const recent = new Date('2026-11-26T14:50:00Z')
  const stale = new Date('2026-11-25T14:50:00Z')
  assert.equal(isNotResponding({ status: 'DOWN', lastCheckedAt: recent }, now), true)
  assert.equal(isNotResponding({ status: 'DOWN', lastCheckedAt: stale }, now), false)
  assert.equal(isNotResponding({ status: 'UP', lastCheckedAt: recent }, now), false)
  assert.equal(isNotResponding({ status: 'UNKNOWN', lastCheckedAt: null }, now), false)
})

void test('a service is down only when every checked address is down', () => {
  const since = new Date('2026-11-20T10:00:00Z')
  const later = new Date('2026-11-21T10:00:00Z')
  const lastCheckedAt = new Date('2026-11-26T14:50:00Z')
  const up = { status: 'UP', statusSince: since, lastCheckedAt } as const
  const down = { status: 'DOWN', statusSince: since, lastCheckedAt } as const
  const unknown = { status: 'UNKNOWN', statusSince: null, lastCheckedAt: null } as const

  assert.deepEqual(serviceReach([], now), { state: 'unknown' })
  assert.deepEqual(serviceReach([unknown], now), { state: 'unknown' })
  assert.deepEqual(serviceReach([up, unknown], now), { state: 'up' })
  assert.deepEqual(serviceReach([up, down], now), { state: 'partial', downCount: 1, checkedCount: 2 })
  assert.deepEqual(serviceReach([down, { ...down, statusSince: later }, unknown], now), {
    state: 'down',
    since: later,
  })
})

void test('a status the monitor has not refreshed for hours is not shown', () => {
  const stale = {
    status: 'DOWN',
    statusSince: new Date('2026-11-20T10:00:00Z'),
    lastCheckedAt: new Date('2026-11-26T08:00:00Z'),
  } as const
  assert.deepEqual(serviceReach([stale], now), { state: 'unknown' })
})

void test('what stands in front and the Tor answer come from clearnet addresses only', () => {
  const sites = [
    { network: 'CLEARNET', front: 'CLOUDFLARE', torAccess: 'BLOCKED' },
    { network: 'CLEARNET', front: 'CLOUDFLARE', torAccess: 'CHALLENGE' },
    { network: 'CLEARNET', front: null, torAccess: null },
    { network: 'ONION', front: 'DDOS_GUARD', torAccess: 'OPEN' },
  ] as const
  assert.deepEqual(siteFronts([...sites]), ['CLOUDFLARE'])
  assert.equal(bestTorAccess([...sites]), 'CHALLENGE')
  assert.equal(bestTorAccess([]), null)
})
