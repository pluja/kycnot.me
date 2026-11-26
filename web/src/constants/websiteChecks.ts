import { makeHelpersForOptions } from '../lib/makeHelpersForOptions'
import { transformCase } from '../lib/strings'

import type { Prisma } from '@prisma/client'

type WebsiteCheckInfo<T extends string | null | undefined = string> = {
  slug: T
  icon: string
  name: string
  // where narrows a search to services the site monitor measured this for. Up and down change by the minute, so
  // those checks only count sites visited since checkedSince.
  where: (checkedSince: Date) => Prisma.ServiceWhereInput
}

export const { dataArray: websiteChecks, getFn: getWebsiteCheckInfo } = makeHelpersForOptions(
  'slug',
  (slug): WebsiteCheckInfo<typeof slug> => ({
    slug,
    icon: 'ri:pulse-line',
    name: slug ? transformCase(slug, 'title') : String(slug),
    where: () => ({}),
  }),
  [
    {
      slug: 'no-cloudflare',
      icon: 'ri:cloud-off-line',
      name: 'Not behind Cloudflare',
      where: () => ({
        sites: {
          // A site we never reached says nothing about what stands in front of it.
          some: { network: 'CLEARNET', status: { not: 'UNKNOWN' } },
          none: { front: 'CLOUDFLARE' },
        },
      }),
    },
    {
      slug: 'tor',
      icon: 'ri:checkbox-circle-line',
      name: 'Allows Tor',
      where: () => ({ sites: { some: { torAccess: 'OPEN' } } }),
    },
    {
      slug: 'onion-up',
      icon: 'onion',
      name: 'Working onion',
      where: (checkedSince) => ({
        sites: { some: { network: 'ONION', status: 'UP', lastCheckedAt: { gte: checkedSince } } },
      }),
    },
    {
      slug: 'responding',
      icon: 'ri:pulse-line',
      name: 'Online now',
      where: (checkedSince) => ({
        sites: { some: { status: 'UP', lastCheckedAt: { gte: checkedSince } } },
      }),
    },
  ] as const satisfies WebsiteCheckInfo[]
)
