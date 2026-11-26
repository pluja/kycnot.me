import { differenceInMonths, differenceInYears } from 'date-fns'
import { orderBy } from 'lodash-es'

import { getAttributeCategoryInfo } from '../constants/attributeCategories'
import { getAttributeTypeInfo } from '../constants/attributeTypes'
import { getCountryInfo } from '../constants/countries'
import { kycLevels } from '../constants/kycLevels'
import { serviceVisibilitiesById } from '../constants/serviceVisibility'
import { READ_MORE_SENTENCE_LINK, verificationStatusesByValue } from '../constants/verificationStatus'

import {
  bestTorAccess,
  formatUptime,
  siteFrontAttributeSlug,
  siteFrontNames,
  siteFronts,
  UPTIME_WINDOW_DAYS,
  uptimePercent,
} from './siteStatus'
import { formatDaysAgo } from './timeAgo'

import type { Prisma, SiteFront, SiteTorAccess } from '@prisma/client'

type NonDbAttribute = Prisma.AttributeGetPayload<{
  select: {
    title: true
    type: true
    category: true
    description: true
    privacyPoints: true
    trustPoints: true
  }
}> & {
  slug: string
  links: {
    url: string
    label: string
    icon: string
  }[]
}

type NonDbAttributeFull = NonDbAttribute & {
  customize: (
    service: Prisma.ServiceGetPayload<{
      select: {
        verificationStatus: true
        serviceVisibility: true
        isRecentlyApproved: true
        approvedAt: true
        createdAt: true
        tosReviewAt: true
        tosReview: true
        onionUrls: true
        i2pUrls: true
        acceptedCurrencies: true
        kycLevel: true
        operatingSince: true
        registrationCountryCode: true
        registeredCompanyName: true
        sites: {
          select: {
            network: true
            front: true
            torAccess: true
            days: { select: { checks: true; failures: true } }
          }
        }
      }
    }>
  ) => Partial<Pick<NonDbAttribute, 'description' | 'title'>> & {
    show: boolean
  }
}

const torAccessAttributes = {
  OPEN: {
    slug: 'loads-over-tor',
    title: 'Loads over Tor',
    type: 'GOOD',
    description:
      'Our monitor opened the regular website through Tor with no block and no bot check. We test this every day.',
  },
  CHALLENGE: {
    slug: 'bot-check-for-tor-visitors',
    title: 'Bot check for Tor visitors',
    type: 'WARNING',
    description:
      'Visitors who arrive through Tor get a bot check before the regular website loads. We test this every day from several Tor exits.',
  },
  BLOCKED: {
    slug: 'blocks-tor-visitors',
    title: 'Blocks Tor visitors',
    type: 'WARNING',
    description:
      'The regular website refused our visits through Tor. We test this every day from several Tor exits.',
  },
} satisfies Record<SiteTorAccess, Pick<NonDbAttribute, 'description' | 'slug' | 'title' | 'type'>>

export const nonDbAttributes: NonDbAttributeFull[] = [
  {
    slug: 'verification-verified',
    title: 'Verified',
    type: 'GOOD',
    category: 'TRUST',
    description: `${verificationStatusesByValue.VERIFICATION_SUCCESS.description} ${READ_MORE_SENTENCE_LINK}`,
    privacyPoints: verificationStatusesByValue.VERIFICATION_SUCCESS.privacyPoints,
    trustPoints: verificationStatusesByValue.VERIFICATION_SUCCESS.trustPoints,
    links: [
      {
        url: '/?verification=verified',
        label: 'Search with this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.verificationStatus === 'VERIFICATION_SUCCESS',
      description: `${verificationStatusesByValue.VERIFICATION_SUCCESS.description} ${READ_MORE_SENTENCE_LINK}\n\nCheck out the [proof](#verification).`,
    }),
  },
  {
    slug: 'verification-approved',
    title: 'Approved',
    type: 'INFO',
    category: 'TRUST',
    description: `${verificationStatusesByValue.APPROVED.description} ${READ_MORE_SENTENCE_LINK}`,
    privacyPoints: verificationStatusesByValue.APPROVED.privacyPoints,
    trustPoints: verificationStatusesByValue.APPROVED.trustPoints,
    links: [
      {
        url: '/?verification=verified&verification=approved',
        label: 'Search with this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.verificationStatus === 'APPROVED',
    }),
  },
  {
    slug: 'verification-community-contributed',
    title: 'Community contributed',
    type: 'WARNING',
    category: 'TRUST',
    description: `${verificationStatusesByValue.COMMUNITY_CONTRIBUTED.description} ${READ_MORE_SENTENCE_LINK}`,
    privacyPoints: verificationStatusesByValue.COMMUNITY_CONTRIBUTED.privacyPoints,
    trustPoints: verificationStatusesByValue.COMMUNITY_CONTRIBUTED.trustPoints,
    links: [
      {
        url: '/?verification=community',
        label: 'With this',
        icon: 'ri:search-line',
      },
      {
        url: '/?verification=verified&verification=approved',
        label: 'Without this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.verificationStatus === 'COMMUNITY_CONTRIBUTED',
    }),
  },
  {
    slug: 'verification-scam',
    title: 'Is SCAM',
    type: 'BAD',
    category: 'TRUST',
    description: `${verificationStatusesByValue.VERIFICATION_FAILED.description} ${READ_MORE_SENTENCE_LINK}`,
    privacyPoints: verificationStatusesByValue.VERIFICATION_FAILED.privacyPoints,
    trustPoints: verificationStatusesByValue.VERIFICATION_FAILED.trustPoints,
    links: [
      {
        url: '/?verification=scam',
        label: 'With this',
        icon: 'ri:search-line',
      },
      {
        url: '/?verification=verified&verification=approved',
        label: 'Without this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.verificationStatus === 'VERIFICATION_FAILED',
      description: `${verificationStatusesByValue.VERIFICATION_FAILED.description} ${READ_MORE_SENTENCE_LINK}\n\nCheck out the [proof](#verification).`,
    }),
  },
  ...kycLevels.map<NonDbAttributeFull>((kycLevel) => ({
    slug: `kyc-level-${kycLevel.id}`,
    title: kycLevel.name,
    type: kycLevel.attributeType,
    category: 'PRIVACY',
    description: kycLevel.description,
    privacyPoints: kycLevel.privacyPoints,
    trustPoints: 0,
    links: [
      {
        url: `/?max-kyc=${kycLevel.id}`,
        label: 'With this or better',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.kycLevel === kycLevel.value,
    }),
  })),
  {
    slug: 'archived',
    title: serviceVisibilitiesById.ARCHIVED.label,
    type: 'WARNING',
    category: 'TRUST',
    description: serviceVisibilitiesById.ARCHIVED.longDescription,
    privacyPoints: 0,
    trustPoints: 0,
    links: [],
    customize: (service) => ({
      show: service.serviceVisibility === 'ARCHIVED',
    }),
  },
  {
    slug: 'recently-approved',
    title: 'Recently approved',
    type: 'WARNING',
    category: 'TRUST',
    description: 'Approved on KYCnot.me less than 15 days ago. Proceed with caution.',
    privacyPoints: 0,
    trustPoints: -10, // keep in sync with recently_approved_factor in prisma/triggers/02_service_score.sql
    links: [],
    customize: (service) => ({
      show: service.isRecentlyApproved,
      description: `Approved on KYCnot.me less than 15 days ago${service.approvedAt ? ` (${formatDaysAgo(service.approvedAt)})` : ''}. Proceed with caution.`,
    }),
  },
  {
    slug: 'cannot-analyse-tos',
    title: "Can't analyse ToS",
    type: 'WARNING',
    category: 'TRUST',
    description:
      'The Terms of Service page is not analysable by our AI. Possible reasons may be: captchas, client side rendering, DDoS protections, or non-text format.',
    privacyPoints: 0,
    trustPoints: -3,
    links: [],
    customize: (service) => ({
      show: service.tosReviewAt !== null && service.tosReview === null,
    }),
  },
  {
    slug: 'has-onion-or-i2p-urls',
    title: 'Has Onion or I2P URLs',
    type: 'GOOD',
    category: 'PRIVACY',
    description: 'Onion (Tor) and I2P URLs enhance privacy and anonymity.',
    privacyPoints: 5,
    trustPoints: 0,
    links: [
      {
        url: '/?networks=onion&networks=i2p',
        label: 'Search with this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.onionUrls.length > 0 || service.i2pUrls.length > 0,
    }),
  },
  {
    slug: 'monero-accepted',
    title: 'Accepts Monero',
    type: 'GOOD',
    category: 'PRIVACY',
    description:
      'This service accepts Monero, a privacy-focused cryptocurrency that provides enhanced anonymity.',
    privacyPoints: 5,
    trustPoints: 0,
    links: [
      {
        url: '/?currencies=xmr',
        label: 'Search with this',
        icon: 'ri:search-line',
      },
    ],
    customize: (service) => ({
      show: service.acceptedCurrencies.includes('MONERO'),
    }),
  },
  {
    slug: 'new-service',
    title: 'New service',
    type: 'WARNING',
    category: 'TRUST',
    description:
      'The service started operations less than a year ago and it does not have a proven track record. Use with caution and follow the [safe swapping rules](https://blog.kycnot.me/p/stay-safe-using-services#the-rules).',
    privacyPoints: 0,
    trustPoints: -4,
    links: [],
    customize: (service) => {
      if (!service.operatingSince) return { show: false }

      const yearsOperated = differenceInYears(new Date(), service.operatingSince)
      if (yearsOperated >= 1) return { show: false }

      const monthsOperated = differenceInMonths(new Date(), service.operatingSince)
      return {
        show: true,
        description: `The service started operations ${
          monthsOperated === 0
            ? 'less than a month'
            : `${String(monthsOperated)} month${monthsOperated > 1 ? 's' : ''}`
        } ago and it does not have a proven track record. Use with caution and follow the [safe swapping rules](https://blog.kycnot.me/p/stay-safe-using-services#the-rules).`,
      }
    },
  },
  {
    slug: 'mature-service',
    title: 'Mature service',
    type: 'GOOD',
    category: 'TRUST',
    description:
      'This service has been operational for at least 2 years. While this indicates stability, it is not a future-proof guarantee.',
    privacyPoints: 0,
    trustPoints: 5,
    links: [],
    customize: (service) => {
      if (!service.operatingSince) return { show: false }

      const yearsOperated = differenceInYears(new Date(), service.operatingSince)
      return {
        show: yearsOperated >= 2,
        description: `This service has been operational for **${String(
          yearsOperated
        )} years**. While this indicates stability, it is not a future-proof guarantee.`,
      }
    },
  },
  {
    slug: 'legally-registered',
    title: 'Legally registered',
    type: 'INFO',
    category: 'TRUST',
    description: 'This service is legally registered as a company.',
    privacyPoints: 0,
    trustPoints: 2,
    links: [],
    customize: (service) => {
      const countryCode = service.registrationCountryCode
      const companyName = service.registeredCompanyName

      if (!countryCode && !companyName) {
        return { show: false }
      }

      const countryInfo = countryCode ? getCountryInfo(countryCode) : null

      return {
        show: true,
        title: 'Legally registered',
        description:
          companyName || countryInfo
            ? `Legally registered${companyName ? ` as **${companyName}**` : ''}${countryInfo ? ` in **${countryInfo.name}**  ${countryInfo.flag}` : ''}.`
            : 'This service is legally registered as a company.',
      }
    },
  },
  {
    slug: 'website-uptime',
    title: 'Website uptime',
    type: 'INFO',
    category: 'TRUST',
    description: `How often the website answered our checks over the last ${String(UPTIME_WINDOW_DAYS)} days. We visit it every 10 minutes.`,
    privacyPoints: 0,
    trustPoints: 0,
    links: [],
    customize: (service) => {
      // The first address is the main one: clearnet when the service has it, its onion otherwise.
      const days = service.sites[0]?.days ?? []
      const percent = uptimePercent(days)
      if (percent === null) return { show: false }
      const badDays = days.filter((day) => day.failures > 0).length
      return {
        show: true,
        title: `${formatUptime(percent)} uptime`,
        description: `The website answered **${formatUptime(percent)}** of our checks over the last ${String(UPTIME_WINDOW_DAYS)} days, with failed checks on ${String(badDays)} ${badDays === 1 ? 'day' : 'days'}. We visit it every 10 minutes.`,
      }
    },
  },
  ...Object.entries(siteFrontNames).map(
    ([front, name]): NonDbAttributeFull => ({
      slug: siteFrontAttributeSlug(front as SiteFront),
      title: `Behind ${name}`,
      type: 'WARNING',
      category: 'PRIVACY',
      description: `This website loads through ${name}, which can read everything you send to it, logins included. Our monitor saw it on its last visit.`,
      privacyPoints: 0,
      trustPoints: 0,
      links:
        front === 'CLOUDFLARE'
          ? [{ url: '/?website=no-cloudflare', label: 'Search without this', icon: 'ri:search-line' }]
          : [],
      customize: (service) => ({ show: siteFronts(service.sites).includes(front as SiteFront) }),
    })
  ),
  ...Object.entries(torAccessAttributes).map(
    ([access, attribute]): NonDbAttributeFull => ({
      ...attribute,
      category: 'PRIVACY',
      privacyPoints: 0,
      trustPoints: 0,
      links:
        access === 'OPEN'
          ? [{ url: '/?website=tor', label: 'Search with this', icon: 'ri:search-line' }]
          : [],
      customize: (service) => ({ show: bestTorAccess(service.sites) === access }),
    })
  ),
]

export function sortAttributes<
  T extends Prisma.AttributeGetPayload<{
    select: {
      title: true
      privacyPoints: true
      trustPoints: true
      category: true
      type: true
    }
  }>,
>(attributes: T[]): T[] {
  return orderBy(
    attributes,
    [
      ({ privacyPoints, trustPoints }) => (privacyPoints + trustPoints < 0 ? 1 : 2),
      ({ privacyPoints, trustPoints }) => Math.abs(privacyPoints + trustPoints),
      ({ type }) => getAttributeTypeInfo(type).order,
      ({ category }) => getAttributeCategoryInfo(category).order,
      'title',
    ],
    ['asc', 'desc', 'asc', 'asc', 'asc']
  )
}

export function makeNonDbAttributes(
  service: Parameters<NonDbAttributeFull['customize']>[0],
  { filter = false }: { filter?: boolean } = {}
) {
  const attributes = nonDbAttributes.map(({ customize, ...attribute }) => ({
    ...attribute,
    ...customize(service),
  }))

  if (filter) return attributes.filter(({ show }) => show)

  return attributes
}
