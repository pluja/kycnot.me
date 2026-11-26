import crypto from 'crypto'
import { execSync } from 'node:child_process'
import { parseArgs } from 'node:util'

import { faker } from '@faker-js/faker'
import {
  AnnouncementType,
  AttributeCategory,
  AttributeType,
  CaseEvidenceType,
  CaseIssueType,
  CaseStatus,
  CaseVisibility,
  CommentIssueType,
  CommentReportOutcome,
  CommentRule,
  CommentStatus,
  ContactCategory,
  ContactStatus,
  Currency,
  EventClass,
  EventOrigin,
  EventSentiment,
  EventType,
  IncidentOutcome,
  IncidentSeverity,
  IncidentState,
  IncidentType,
  LegalChangeLevel,
  LegalDocumentKind,
  PrismaClient,
  AuditAction,
  AuditTargetType,
  ServiceSuggestionStatus,
  ServiceUserRole,
  type Prisma,
  type User,
  type ServiceVisibility,
  ServiceSuggestionType,
  VerificationStepStatus,
  type VerificationStatus,
} from '@prisma/client'
import { differenceInDays, isPast, subDays } from 'date-fns'
import { uniqBy } from 'lodash-es'
import { generateUsername } from 'unique-username-generator'

import { getCaseStatusInfo } from '../src/constants/caseStatus'
import { countries } from '../src/constants/countries'
import { defaultCheckTexts } from '../src/constants/evidenceCheckTexts'
import { kycLevels } from '../src/constants/kycLevels'
import { undefinedIfEmpty } from '../src/lib/arrays'
import { eventKindToFields, type EventKind } from '../src/lib/eventKind'
import { outcomeForProblems } from '../src/lib/experiences'
import { transformCase } from '../src/lib/strings'

// Exit if not in development mode
if (process.env.NODE_ENV === 'production') {
  console.error("This script can't run in production mode")
  process.exit(1)
}

/** Duplicate of parseIntWithFallback in src/lib/numbers.ts */
function parseIntWithFallback<F = null>(value: unknown, fallback: F = null as F) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return fallback
  return parsed
}

/** Duplicate of hashUserSecretToken in src/lib/userSecretToken.ts */
function hashUserSecretToken(token: string): string {
  return crypto.createHash('sha512').update(token).digest('hex')
}

/** Duplicate of generateUserSecretToken in src/lib/userSecretToken.ts */
export function generateUserSecretToken() {
  const LOWERCASE_VOWEL_CHARACTERS = ['a', 'e', 'i', 'o', 'u'] as const
  return [
    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),
    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),

    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),
    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),

    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),
    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),

    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),
    faker.helpers.arrayElement(LOWERCASE_VOWEL_CHARACTERS),
    faker.string.alpha({ length: 1, casing: 'lower', exclude: LOWERCASE_VOWEL_CHARACTERS }),

    faker.string.numeric(1),
    faker.string.numeric(1),
    faker.string.numeric(1),
    faker.string.numeric(1),
  ].join('')
}

/** Duplicate of createAccount in src/lib/accountCreate.ts */
async function createAccount(preGeneratedToken?: string) {
  const token = preGeneratedToken ?? generateUserSecretToken()
  const verifiedLink = faker.helpers.maybe(() => faker.internet.url(), { probability: 0.5 })

  const user = await prisma.user.create({
    data: {
      name: `${generateUsername('_')}_${Math.floor(Math.random() * 10000).toString()}`,
      secretTokenHash: hashUserSecretToken(token),
      notificationPreferences: { create: {} },
      verifiedLink,
      verified: !!verifiedLink,
      admin: faker.datatype.boolean({ probability: 0.1 }),
    },
    include: {
      serviceAffiliations: true,
    },
  })

  return { token, user }
}

const prisma = new PrismaClient()

const generateFakeAttribute = () => {
  const title = transformCase(faker.lorem.words({ min: 1, max: 4 }), 'sentence')
  const slug = `${faker.helpers.slugify(title).toLowerCase()}-${faker.string.numeric({ length: 2 })}`
  const type = faker.helpers.arrayElement(Object.values(AttributeType))
  const category = faker.helpers.arrayElement(
    Object.values(AttributeCategory).filter((c) => c !== AttributeCategory.KYC)
  )
  const attributePointsByType = {
    [AttributeType.GOOD]: { min: 0, max: 10 },
    [AttributeType.BAD]: { min: -10, max: 0 },
    [AttributeType.WARNING]: { min: -5, max: 0 },
    [AttributeType.INFO]: { min: 0, max: 0 },
  } as const satisfies Record<AttributeType, Parameters<typeof faker.number.int>[0]>
  const attributePointsByTypeWrongCategory = {
    [AttributeType.GOOD]: { min: 0, max: 1 },
    [AttributeType.BAD]: { min: -1, max: 0 },
    [AttributeType.WARNING]: { min: -1, max: 0 },
    [AttributeType.INFO]: { min: 0, max: 0 },
  } as const satisfies Record<AttributeType, Parameters<typeof faker.number.int>[0]>

  return {
    title,
    slug,
    description: faker.lorem.sentences({ min: 1, max: 3 }),
    privacyPoints:
      category === 'PRIVACY'
        ? faker.number.int(attributePointsByType[type])
        : faker.number.int(attributePointsByTypeWrongCategory[type]),
    trustPoints:
      category === 'TRUST'
        ? faker.number.int(attributePointsByType[type])
        : faker.number.int(attributePointsByTypeWrongCategory[type]),
    category,
    type,
  } as const satisfies Prisma.AttributeCreateInput
}

const categoriesToCreate = [
  {
    name: 'Exchange',
    namePluralLong: 'Exchanges',
    slug: 'exchange',
    holdsFunds: true,
    icon: 'ri:arrow-left-right-fill',
  },
  {
    name: 'VPN',
    namePluralLong: 'VPNs',
    slug: 'vpn',
    icon: 'ri:door-lock-fill',
  },
  {
    name: 'Email',
    namePluralLong: 'Email providers',
    slug: 'email',
    icon: 'ri:mail-fill',
  },
  {
    name: 'Hosting',
    namePluralLong: 'Hostings',
    slug: 'hosting',
    icon: 'ri:server-fill',
  },
  {
    name: 'VPS',
    namePluralLong: 'VPS providers',
    slug: 'vps',
    icon: 'ri:function-add-fill',
  },
  {
    name: 'Gift Cards',
    namePluralLong: 'Gift cards',
    slug: 'gift-cards',
    holdsFunds: true,
    icon: 'ri:gift-line',
  },
  {
    name: 'Goods',
    namePluralLong: 'Goods providers',
    slug: 'goods',
    holdsFunds: true,
    icon: 'ri:shopping-basket-fill',
  },
  {
    name: 'Travel',
    namePluralLong: 'Travel services',
    slug: 'travel',
    icon: 'ri:plane-fill',
  },
  {
    name: 'SMS',
    namePluralLong: 'SMS providers',
    slug: 'sms',
    icon: 'ri:message-2-fill',
  },
  {
    name: 'Store',
    namePluralLong: 'Stores',
    slug: 'store',
    holdsFunds: true,
    icon: 'ri:store-2-line',
  },
  {
    name: 'Tool',
    namePluralLong: 'Tools',
    slug: 'tool',
    icon: 'ri:tools-fill',
  },
  {
    name: 'Market',
    namePluralLong: 'Markets',
    slug: 'market',
    holdsFunds: true,
    icon: 'ri:price-tag-3-line',
  },
  {
    name: 'Aggregator',
    namePluralLong: 'Aggregators',
    slug: 'aggregator',
    holdsFunds: true,
    icon: 'ri:list-ordered',
  },
  {
    name: 'AI',
    namePluralLong: 'AI services',
    slug: 'ai',
    icon: 'ri:ai-generate-2',
  },
  {
    name: 'CEX',
    namePluralLong: 'CEXs',
    slug: 'cex',
    holdsFunds: true,
    icon: 'ri:rotate-lock-fill',
  },
  {
    name: 'DEX',
    namePluralLong: 'DEXs',
    slug: 'dex',
    holdsFunds: true,
    icon: 'ri:fediverse-line',
  },
] as const satisfies Prisma.CategoryCreateInput[]

const serviceNames = [
  'MajesticBank',
  'eXch',
  'Mullvad VPN',
  'iVPN',
  'Coinbase',
  'Binance',
  'Kraken',
  'Coinbase Pro',
  'Bitfinex',
  'KuCoin',
  'Bitstamp',
  'Gemini',
  'Bitpanda',
  'Bitpanda Pro',
  'MyNymBox',
  'ProtonVPN',
  'Proxystore',
  'WizardSwap',
  'OrangeFren',
  'Trocador',
  'Bisq',
  'Sms4Sats',
  'Vexl',
  'Haveno',
  'BasicSwap Beta',
  'TheLongServiceName Service',
  'TheVeryVeryVeryLongServiceName Service',
  'The Very Very Very Long Service Name Service',
  'The %4W3*ird _?sym[bol$] $#ervice',
  'The <script>alert("XSS")</script> Service',
  'Random',
  'Anonymous',
  'Atomic Technologies',
  'France',
  '8a9a j9a0',
]

const serviceDescriptions = [
  "Buy and sell bitcoin for fiat (or other cryptocurrencies) privately and securely using Bisq's peer-to-peer network and open-source desktop software. No registration required.",
  'Bitcoin -> Monero atomic swaps, securely and in a decentralized manner using a state-of-the-art cryptographic protocol and open-source desktop software.',
  'P2P exchange bitcoin for national currencies. Robosats simplifies the peer-to-peer user experience.',
  'Anonymous exchange: Exchange Bitcoin to Monero and vice versa.',
  'Private web Hosting, KVM VPS, Dedicated Servers, Domain Names and VPN.',
  'SMS verification numbers online, pay using the Lightning Network. Cheap, easy, fast and anonymous.',
  'Hosting solutions, servers, domain registrations and dns parking. We do not require any personal information. Pay with Bitcoin and Monero.',
  'Send and receive sms messages via an XMPP client. You can also make and receive phone calls.',
  'VPN with unlimited bandwidth, dedicated servers without hard drives, no logging VPN service that accepts Monero.',
  'Privacy-first automated crytpocurrency swaps without registration.',
  'High-speed VPN available with multiple protocols, with strict no-logs policy and based in Switzerland.',
  'No logs, fully anonymous VPN. Resist Online Surveillance.',
  'Boltz is a non-custodial Bitcoin bridge built to swap between different Bitcoin layers like the Liquid and Lightning Network. Boltz Swaps are non-custodial, which means users can always rest assured to be in full control of their bitcoin throughout the entire flow of a swap.',
  'Iceland-based freedom of speech web hosting provider offering high-quality and secure web hosting solutions to its customers worldwide, with an award-winning customer support team.',
  'Privacy-friendly VPN with strong cryptography, no logs, anonymous payment methods, and Tor and I2P access. They support OpenVPN and WireGuard.',
  'Peach is a mobile application that connects Bitcoin Buyers & Sellers together. Buy or sell bitcoin peer-to-peer, anywhere, at anytime, with the payment method of your choice.',
  'Use GPT4 (and more) without accounts, subscriptions or credit cards. The interface runs on a pay-per-query model via Lightning.',
  'Xchange.me offers a cryptocurrency exchange service that allows you to exchange cryptocurrency through a fast automated process. No registration process or lengthy verification is needed.',
  'Exchange more than 1200+ coins on all available networks, quickly and easily.',
  'Swap between coins with fast and easy user experience, no sign-up required.',
  'Instant swap service, with no mandatory account registration. Fixed and floating rates.',
  'P2P marketplace that accepts Monero. It is similar to MoneroMarket and Facebook Marketplace. Messenger for buyer/seller is included with PGP encryption.',
]

// One entry per legal document a service publishes, with the changes recorded
// against it. Mirrors what the crawler produces so the UI can be checked locally.
const legalDocumentSeeds = [
  {
    kind: LegalDocumentKind.TERMS,
    url: '/terms',
    revisions: [
      {
        changeLevel: LegalChangeLevel.MATERIAL,
        summary: 'Adds a requirement to verify identity before withdrawals above a threshold.',
      },
      // Material but unsummarized: the summary model call can fail in production,
      // and the UI has a branch for it that would otherwise never be exercised.
      { changeLevel: LegalChangeLevel.MATERIAL, summary: null },
    ],
  },
  {
    kind: LegalDocumentKind.PRIVACY,
    url: '/privacy',
    revisions: [
      {
        changeLevel: LegalChangeLevel.MATERIAL,
        summary: 'Extends connection log retention from 7 to 90 days.',
      },
      // Minor changes are recorded but filtered out of the public list.
      { changeLevel: LegalChangeLevel.MINOR, summary: null },
    ],
  },
  { kind: LegalDocumentKind.AML, url: '/aml-policy', revisions: [] },
] as const satisfies {
  kind: LegalDocumentKind
  revisions: { changeLevel: LegalChangeLevel; summary: string | null }[]
  url: string
}[]

const tosReviewExamples: PrismaJson.TosReview[] = [
  {
    kycLevel: 1,
    summary: '**Non-KYC exchange** with strong privacy features, but registered in Belize.',
    complexity: 'medium',
    contentHash: faker.string.uuid(),
    highlights: [
      {
        title: 'No KYC Required',
        content: 'No KYC or Source of Funds verification required for transactions.',
        rating: 'positive',
        topic: 'verification',
        evidence:
          'We do not require users to submit identity documents in order to create or complete an order.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Privacy Protection',
        content: 'No metadata collection (IP addresses, browser information, etc.).',
        rating: 'positive',
        topic: 'logging',
        evidence:
          'We do not retain IP addresses, browser fingerprints or other connection metadata after an order completes.',
        sourceUrl: 'https://example.com/privacy',
      },
      {
        title: 'Tor Support',
        content: 'Offers .onion address for enhanced privacy through Tor network.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, offers .onion address for enhanced privacy through Tor network.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Transparency',
        content: 'Provides proof of reserves on request, enhancing trust.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, provides proof of reserves on request, enhancing trust.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Privacy Coins',
        content: 'Supports privacy-focused cryptocurrencies like Monero.',
        rating: 'positive',
        topic: 'logging',
        evidence: 'Per our terms, supports privacy-focused cryptocurrencies like Monero.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Jurisdiction Risk',
        content: 'Registered in Belize which may have lax regulatory oversight.',
        rating: 'negative',
        topic: 'jurisdiction',
        evidence: 'Per our terms, registered in Belize which may have lax regulatory oversight.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Transaction Risk',
        content: 'Mixed pool transactions may lead to frozen funds on major exchanges.',
        rating: 'negative',
        topic: 'fundBlocking',
        evidence: 'Per our terms, mixed pool transactions may lead to frozen funds on major exchanges.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Privacy Trade-off',
        content: 'Aggregated pool reduces risk of frozen funds but compromises privacy.',
        rating: 'neutral',
        topic: 'logging',
        evidence: 'Per our terms, aggregated pool reduces risk of frozen funds but compromises privacy.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Mobile Security',
        content: 'Mobile wallets recommended only if available on F-Droid (reproducible builds).',
        rating: 'neutral',
        topic: 'other',
        evidence:
          'Per our terms, mobile wallets recommended only if available on F-Droid (reproducible builds).',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Messaging Security',
        content: 'Avoid Telegram bots for exchanges due to lack of end-to-end encryption.',
        rating: 'negative',
        topic: 'other',
        evidence: 'Per our terms, avoid Telegram bots for exchanges due to lack of end-to-end encryption.',
        sourceUrl: 'https://example.com/terms',
      },
    ],
  },
  {
    kycLevel: 2,
    summary:
      'MajesticBank offers privacy-conscious crypto exchange services, with no mandatory registration, no logging, encryption, and optional JavaScript usage. Ensures anonymity and sovereignty through privacy-oriented features like Tor access and log-free practices.',
    complexity: 'low',
    contentHash: faker.string.uuid(),
    highlights: [
      {
        title: 'Anonymous Exchange',
        content: 'Registration is not required, supporting anonymous exchanges.',
        rating: 'positive',
        topic: 'verification',
        evidence: 'Per our terms, registration is not required, supporting anonymous exchanges.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Limited Data Retention',
        content: 'No logs are kept, and exchange data is deleted upon request or after two weeks.',
        rating: 'positive',
        topic: 'dataSharing',
        evidence:
          'Per our terms, no logs are kept, and exchange data is deleted upon request or after two weeks.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Strong Encryption',
        content: 'Military-grade encryption ensures user data security.',
        rating: 'positive',
        topic: 'logging',
        evidence: 'Per our terms, military-grade encryption ensures user data security.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Optional JavaScript',
        content: 'Optional JavaScript enhances security for privacy-conscious users.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, optional JavaScript enhances security for privacy-conscious users.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Hidden Transactions',
        content: 'Default hidden transaction ID prioritizes user privacy.',
        rating: 'positive',
        topic: 'fundBlocking',
        evidence: 'Per our terms, default hidden transaction ID prioritizes user privacy.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Clean Coin History',
        content: 'Clean coin history ensures safe usability of exchanged cryptocurrencies.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, clean coin history ensures safe usability of exchanged cryptocurrencies.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Tor Support',
        content: 'Recommended Tor v3 hidden service for secure access supports self-sovereignty.',
        rating: 'positive',
        topic: 'other',
        evidence:
          'Per our terms, recommended Tor v3 hidden service for secure access supports self-sovereignty.',
        sourceUrl: 'https://example.com/terms',
      },
    ],
  },
  {
    kycLevel: 3,
    summary:
      '**SideShift.ai blocks users from certain countries** including the US, North Korea, and others. Restrictions on SideShift Token (XAI) apply particularly for US residents, limiting functionality and access.',
    complexity: 'low',
    contentHash: faker.string.uuid(),
    highlights: [
      {
        title: 'No KYC Mentioned',
        content: 'The terms never mention KYC, a plus for anonymity in jurisdictions that are not blocked.',
        rating: 'positive',
        topic: 'verification',
        evidence: 'You may use the service without creating an account or providing personal information.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Privacy-First Design',
        content: 'The terms name no data collection at all, which points to a privacy-first design.',
        rating: 'positive',
        topic: 'logging',
        evidence: 'We collect only the information strictly needed to process your order.',
        sourceUrl: 'https://example.com/privacy',
      },
    ],
  },
  {
    kycLevel: 4,
    summary:
      '**SideShift.ai blocks users from certain countries** including the US, North Korea, and others. Restrictions on SideShift Token (XAI) apply particularly for US residents, limiting functionality and access.',
    complexity: 'low',
    contentHash: faker.string.uuid(),
    highlights: [
      {
        title: 'No KYC Mentioned',
        content: 'The terms never mention KYC, a plus for anonymity in jurisdictions that are not blocked.',
        rating: 'positive',
        topic: 'verification',
        evidence: 'You may use the service without creating an account or providing personal information.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Privacy-First Design',
        content: 'The terms name no data collection at all, which points to a privacy-first design.',
        rating: 'positive',
        topic: 'logging',
        evidence: 'We collect only the information strictly needed to process your order.',
        sourceUrl: 'https://example.com/privacy',
      },
    ],
  },
  {
    kycLevel: 0,
    summary:
      '**Kyun! Terms of Service** emphasize data collection with potential privacy risks. Key clauses suggest user tracking, require KYC for services, and describe limited protections for anonymity.',
    complexity: 'medium',
    contentHash: faker.string.uuid(),
    highlights: [
      {
        title: 'Tor Integration',
        content: 'Integration with Tor for enhanced anonymity.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, integration with Tor for enhanced anonymity.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Transparency Measures',
        content: 'A published canary file and PGP keys provide additional transparency.',
        rating: 'positive',
        topic: 'other',
        evidence: 'Per our terms, a published canary file and PGP keys provide additional transparency.',
        sourceUrl: 'https://example.com/terms',
      },
      {
        title: 'Data Control',
        content: 'Privacy Policy indicates a degree of user control over personal data requests.',
        rating: 'neutral',
        topic: 'dataSharing',
        evidence:
          'Per our terms, privacy Policy indicates a degree of user control over personal data requests.',
        sourceUrl: 'https://example.com/terms',
      },
    ],
  },
]

const eventTitles = [
  'Service maintenance scheduled',
  'Server outage reported',
  'New feature launched',
  'Security update released',
  'Price changes announced',
  'Service temporarily unavailable',
  'Verification process changed',
  'High traffic warning',
  'API changes coming soon',
  'Database maintenance',
  'KYC policy updated',
  'Privacy policy update',
  'New cryptocurrencies added',
  'Lower fees promotion',
  'Important security notification',
  'Partial service disruption',
  'Full service restored',
  'Address format changed',
  'Exchange rate issues fixed',
  'Holiday operating hours',
]

const incidentTitles = [
  'Hot wallet drained in an exploit',
  'Withdrawals halted after a custodial breach',
  'User database exposed by a misconfigured backup',
  'Mass account freezes following a compliance review',
  'Operator went dark with user balances',
  'Third-party payment processor seized funds',
]

const generateFakeCase = (serviceId: number, userIds: number[]) => {
  const status = faker.helpers.arrayElement(Object.values(CaseStatus))
  const isResolved = status === CaseStatus.RESOLVED
  const evidenceCount = faker.number.int({ min: 1, max: 3 })
  // Keep the dates in the order they happen: the problem, then the report, then
  // publication, then any resolution.
  const createdAt = faker.date.recent({ days: 120 })
  const publishedAt = getCaseStatusInfo(status).public
    ? faker.date.between({ from: createdAt, to: new Date() })
    : null

  return {
    title: faker.helpers.arrayElement([
      'Withdrawal stuck pending for weeks',
      'Funds frozen after a routine swap',
      'Unexpected KYC demand mid-transaction',
      'Account closed without explanation',
      'Support unresponsive after failed payout',
    ]),
    issueType: faker.helpers.arrayElement(Object.values(CaseIssueType)),
    status,
    summaryMd: faker.lorem.paragraphs(2, '\n\n'),
    amountText: faker.helpers.maybe(
      () => `${faker.number.float({ min: 0.01, max: 5, fractionDigits: 4 }).toFixed(4)} BTC`,
      { probability: 0.6 }
    ),
    externalSource: faker.helpers.maybe(() => faker.internet.url(), { probability: 0.7 }),
    occurredAt: faker.helpers.maybe(() => faker.date.recent({ days: 30, refDate: createdAt }), {
      probability: 0.7,
    }),
    createdAt,
    publishedAt,
    resolvedAt: isResolved ? faker.date.between({ from: publishedAt ?? createdAt, to: new Date() }) : null,
    resolutionMd: isResolved ? faker.lorem.sentence() : null,
    service: { connect: { id: serviceId } },
    createdBy: { connect: { id: faker.helpers.arrayElement(userIds) } },
    reportedBy: faker.helpers.maybe(() => ({ connect: { id: faker.helpers.arrayElement(userIds) } }), {
      probability: 0.5,
    }),
    evidence: {
      create: Array.from({ length: evidenceCount }, (_unused, index) => ({
        type: faker.helpers.arrayElement(Object.values(CaseEvidenceType)),
        description: faker.lorem.words({ min: 1, max: 3 }),
        bodyMd: faker.lorem.sentence(),
        visibility: faker.helpers.weightedArrayElement([
          { weight: 4, value: CaseVisibility.PUBLIC },
          { weight: 4, value: CaseVisibility.PARTICIPANTS },
          { weight: 2, value: CaseVisibility.STAFF },
        ]),
        order: index,
      })),
    },
    updates: {
      create: Array.from({ length: faker.number.int({ min: 0, max: 3 }) }, () => ({
        bodyMd: faker.lorem.paragraph(),
        visibility: faker.helpers.weightedArrayElement([
          { weight: 4, value: CaseVisibility.PUBLIC },
          { weight: 4, value: CaseVisibility.PARTICIPANTS },
          { weight: 2, value: CaseVisibility.STAFF },
        ]),
        author: { connect: { id: faker.helpers.arrayElement(userIds) } },
      })),
    },
  } satisfies Prisma.CaseCreateInput
}

const generateFakeEvent = (serviceId: number) => {
  // Weighted like production: listing edits dominate, incidents are rare.
  const kind = faker.helpers.weightedArrayElement<EventKind | 'CHANGE'>([
    { weight: 50, value: 'CHANGE' },
    { weight: 20, value: 'INFO' },
    { weight: 12, value: 'UPDATE' },
    { weight: 12, value: 'WARNING' },
    { weight: 6, value: 'INCIDENT' },
  ])
  const fields =
    kind === 'CHANGE'
      ? { class: EventClass.CHANGE, sentiment: EventSentiment.NEUTRAL, type: EventType.UPDATE }
      : eventKindToFields(kind)

  const visible = faker.datatype.boolean(0.9)
  const startedAt = faker.date.between({
    from: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
    to: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  })
  const endedAt = faker.helpers.arrayElement([
    faker.date.between({
      from: startedAt,
      to: new Date(startedAt.getTime() + faker.number.int({ min: 1, max: 14 }) * 24 * 60 * 60 * 1000),
    }),
    null,
    new Date(startedAt),
  ])

  // CHANGE rows come from the edit pipeline; the rest are curated or automated.
  const origin =
    kind === 'CHANGE'
      ? EventOrigin.MONITOR
      : faker.helpers.weightedArrayElement<EventOrigin>([
          { weight: 6, value: EventOrigin.STAFF },
          { weight: 2, value: EventOrigin.USER },
          { weight: 1, value: EventOrigin.AI },
          { weight: 1, value: EventOrigin.MONITOR },
        ])

  const state = endedAt && endedAt > startedAt ? IncidentState.RESOLVED : IncidentState.ONGOING

  return {
    title: faker.helpers.arrayElement(kind === 'INCIDENT' ? incidentTitles : eventTitles),
    content: faker.lorem.paragraphs({ min: 1, max: 3 }, '\n\n'),
    source: faker.helpers.maybe(() => faker.internet.url(), { probability: 0.7 }),
    ...fields,
    origin,
    visible,
    startedAt,
    endedAt,
    service: { connect: { id: serviceId } },
    ...(kind === 'INCIDENT'
      ? {
          incident: {
            create: {
              type: faker.helpers.arrayElement(Object.values(IncidentType)),
              severity: faker.helpers.weightedArrayElement<IncidentSeverity>([
                { weight: 3, value: IncidentSeverity.LOW },
                { weight: 4, value: IncidentSeverity.MEDIUM },
                { weight: 3, value: IncidentSeverity.HIGH },
                { weight: 2, value: IncidentSeverity.CRITICAL },
              ]),
              state,
              occurredAt: startedAt,
              resolvedAt: state === IncidentState.RESOLVED ? endedAt : null,
              outcome:
                state === IncidentState.RESOLVED
                  ? faker.helpers.arrayElement(Object.values(IncidentOutcome))
                  : null,
              amountText: faker.helpers.maybe(
                () => `~${faker.number.float({ min: 0.5, max: 400, fractionDigits: 1 }).toString()} BTC`,
                { probability: 0.6 }
              ),
            },
          },
        }
      : {}),
  } satisfies Prisma.EventCreateInput
}

const generateFakeService = (users: User[]) => {
  const status = faker.helpers.weightedArrayElement<VerificationStatus>([
    { weight: 20, value: 'VERIFICATION_SUCCESS' },
    { weight: 30, value: 'APPROVED' },
    { weight: 40, value: 'COMMUNITY_CONTRIBUTED' },
    { weight: 10, value: 'VERIFICATION_FAILED' },
  ])
  const name = faker.helpers.arrayElement(serviceNames)
  const slug = `${faker.helpers.slugify(name).toLowerCase()}-${faker.string.alphanumeric({ length: 6, casing: 'lower' })}`

  const tosReview = faker.helpers.maybe(() => faker.helpers.arrayElement(tosReviewExamples), {
    probability: 0.8,
  })
  const serviceVisibility = faker.helpers.weightedArrayElement<ServiceVisibility>([
    { weight: 80, value: 'PUBLIC' },
    { weight: 10, value: 'UNLISTED' },
    { weight: 5, value: 'HIDDEN' },
    { weight: 5, value: 'ARCHIVED' },
  ])
  const approvedAt =
    status === 'APPROVED' || status === 'VERIFICATION_SUCCESS' ? faker.date.recent({ days: 30 }) : null

  return {
    name,
    slug,
    previousSlugs: faker.helpers.maybe(() => [`${slug}-old`], { probability: 0.5 }),
    description: faker.helpers.arrayElement(serviceDescriptions),
    kycLevel: faker.helpers.arrayElement(kycLevels.map((level) => level.value)),
    kycPolicyMd: faker.helpers.maybe(
      () =>
        faker.helpers.arrayElement([
          'This exchange uses its own liquidity and is privacy-friendly. Refunds processed without additional verification.',
          'This exchange refunds transactions that fail their AML check. In very rare cases funds may be blocked if a legal order demands it or stolen coins are involved. Past history is very good.',
          "This exchange usually refunds transactions that fail their AML check, but if the deposit triggers their Liquidity Provider's AML system, funds may be blocked until KYC/SoF verification is passed.",
          'Support confirmed: if the deposit fails a full AML check, the exchange may proceed via a partner DEX with an additional 1.8-2.1% fee. Otherwise, users who decline may request a refund.',
        ]),
      { probability: 0.4 }
    ),
    overallScore: 0,
    privacyScore: 0,
    trustScore: 0,
    serviceVisibility,
    verificationStatus: status,
    verificationSummary:
      status === 'VERIFICATION_SUCCESS' || status === 'VERIFICATION_FAILED' ? faker.lorem.paragraph() : null,
    verificationRequests: {
      create: uniqBy(
        Array.from({ length: faker.number.int({ min: 0, max: 10 }) }, () => ({
          userId: faker.helpers.arrayElement(users).id,
        })),
        'userId'
      ),
    },
    verificationProofMd:
      status === 'VERIFICATION_SUCCESS' || status === 'VERIFICATION_FAILED' ? faker.lorem.paragraphs() : null,
    verificationSteps:
      (status === 'VERIFICATION_SUCCESS' || status === 'VERIFICATION_FAILED') && faker.datatype.boolean(0.75)
        ? {
            create: Array.from({ length: faker.number.int({ min: 1, max: 5 }) }, () => ({
              title: faker.lorem.sentence(),
              description: faker.lorem.paragraph(),
              status: faker.helpers.arrayElement(Object.values(VerificationStepStatus)),
              showBanner: faker.datatype.boolean(0.5),
              evidenceMd: faker.lorem.paragraph(),
              createdAt: faker.date.recent(),
              updatedAt: faker.date.recent(),
            })),
          }
        : undefined,
    referral: faker.helpers.arrayElement([
      `?ref=${faker.string.alphanumeric(6)}`,
      `/ref/${faker.string.alphanumeric(6)}`,
    ]),
    acceptedCurrencies: faker.helpers.arrayElements(Object.values(Currency), { min: 1, max: 5 }),
    serviceUrls: faker.helpers.multiple(() => faker.internet.url(), { count: { min: 1, max: 3 } }),
    tosUrls: faker.helpers.multiple(() => faker.internet.url(), { count: { min: 1, max: 2 } }),
    onionUrls: faker.helpers.multiple(
      () => `http://${faker.string.alphanumeric({ length: 56, casing: 'lower' })}.onion`,
      { count: { min: 0, max: 2 } }
    ),
    i2pUrls: faker.helpers.multiple(
      () => `http://${faker.string.alphanumeric({ length: 52, casing: 'lower' })}.b32.i2p`,
      { count: { min: 0, max: 2 } }
    ),
    imageUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=random&format=svg`,
    registrationCountryCode: faker.helpers.maybe(() => faker.helpers.arrayElement(countries).code, {
      probability: 0.7,
    }),
    registeredCompanyName: faker.helpers.maybe(() => faker.company.name(), {
      probability: 0.6,
    }),
    listedAt:
      serviceVisibility === 'PUBLIC' || serviceVisibility === 'ARCHIVED'
        ? faker.date.recent({ days: 30 })
        : null,
    verifiedAt: status === 'VERIFICATION_SUCCESS' ? faker.date.recent({ days: 30 }) : null,
    spamAt: status === 'VERIFICATION_FAILED' ? faker.date.recent({ days: 30 }) : null,
    approvedAt,
    isRecentlyApproved: !!approvedAt && isPast(approvedAt) && differenceInDays(new Date(), approvedAt) < 15,
    tosReview,
    tosReviewAt: tosReview
      ? faker.date.recent()
      : faker.helpers.maybe(() => faker.date.recent(), { probability: 0.5 }),
    internalNotes: faker.helpers.maybe(
      () => ({
        create: {
          content: faker.lorem.paragraph(),
          addedByUserId: faker.helpers.arrayElement(users.filter((user) => user.admin)).id,
        },
      }),
      { probability: 0.33 }
    ),
    strictCommentingEnabled: faker.datatype.boolean(0.33333),
    proofHint: faker.helpers.maybe(() => 'Your order ID, like aBCDEFg1Hi.', { probability: 0.3 }),
    ...(faker.datatype.boolean(0.4)
      ? {
          proofHint: 'Your order ID from the exchange page, like IXHUTQ.',
          proofLookupUrl: `https://${faker.internet.domainName()}/exchange/{id}`,
          proofIdPattern: '[A-Z0-9]{6}',
        }
      : {}),
  } as const satisfies Prisma.ServiceCreateInput
}

const commentList = [
  'This service is amazing!',
  "I've had a great experience with this service.",
  'Would recommend to everyone.',
  'Not the best service, but it works.',
  "I've had some issues with this service.",
  'Avoid this service at all costs.',
  "It's been over 12 hours. Page just says 'Something went wrong. Try to generate new circuit or get back to homepage' entering exchange ID in track says it cannot be found. out $500",
  'Wow man so slow exchange im starting to think i just got scammed',
  "takes very long to swap. Waiting for almost 2h using 'Priority' transaction but still waiting. Reasonable service but very slow. Thank you",
  'If you are in a hurry, i advise against using this site. It took 2h to process...',
  'I had to wait 2 hours for my transaction to be processed. I was very disappointed.',
  'Good service, low fees, would use again.',
  'exchange on majesticbank takes 30 minutes after confirmations and slower compared to other eXchange services but trusted too.',
  'scam',
  'test',
  'good morning everyone',
  'shitty service, bad support team, avoid',
  'hey admin, please could you check the service URLs? they seem to have changed',
  'they are now accepting lightning payments, which is great!',
  'I have been using this service for a while now and I must say that it is one of the best I have used. The customer support is excellent and the service is very reliable. I would highly recommend this service to anyone looking for a reliable and trustworthy service.',
  'last time i used this was a long ago, but they were good',

  // Positive, high-quality reviews
  'This service is amazing! The transaction was smooth and support team was very helpful throughout.',
  "I've had a great experience with this service. Fast processing times and reasonable fees.",
  'Would definitely recommend to everyone - saved me a lot in fees compared to competitors.',
  'Their new Lightning Network integration is fantastic. Makes transactions so much faster.',
  "One of the most reliable services I've used in 5+ years of crypto trading.",

  // Balanced/Mixed reviews
  'Not the best service, but it works well enough for basic transactions.',
  "I've had some issues but support helped resolve them quickly.",
  'Exchange rates could be better but service is reliable.',
  'A bit slow sometimes but very secure and trustworthy.',
  'Interface needs work but core functionality is solid.',

  // Negative but legitimate reviews
  'Avoid this service if you need fast transactions. Too slow.',
  'Support took 3 days to respond to my ticket. Not acceptable.',
  'Fees are higher than advertised. Be careful.',
  'Site was down for maintenance during peak hours.',
  'Mobile experience is terrible, desktop only works properly.',

  // Spam/Low quality
  'scam scam scam!!!11',
  'WORST SERVICE EVER!!!!!',
  'test test',
  'first',
  'nice',
  'good',
  'hi admin',
  'check dm',
  'lol',
  '+1',

  // Potential scam/fraud
  'DOUBLE YOUR BITCOIN - Send 0.1 BTC to address xyz123...',
  'FREE CRYPTO GIVEAWAY at totally-legit-site.com',
  'DM me for special rates',
  'WhatsApp +123456789 for instant exchange',
  'Guaranteed 100% returns daily!!!',

  // Time-wasting/Trolling
  'Does this work with Dogecoin? Asking for my cat.',
  'Instructions unclear, bought a lambo instead',
  'When moon? When lambo?',
  'This is the way',
  'HODL!!!',

  // Long rambling reviews
  "I have been using this service for approximately 2.4 years and I must say that while initially I was skeptical due to the interface design choices particularly the color scheme which reminds me of my grandmother's curtains from the 1970s but that's besides the point because ultimately what matters is functionality and in that regard I can definitively state that based on my extensive experience with various competing services including but not limited to...",

  // Technical issues/bugs
  "It's been over 12 hours. Page just says 'Something went wrong. Try to generate new circuit or get back to homepage' entering exchange ID in track says it cannot be found. out $500",
  'Error 404 on confirmation page',
  'API keeps timing out',
  'Cloudflare is blocking access',
  'KYC verification stuck at 99%',

  // Legitimate but poorly written
  'gud service fast n cheap',
  'works ok i guess',
  'better then others maybe',
  'ya its fine whatever',
  'does job',

  // Support questions/issues
  'hey admin, please check support ticket #12345',
  'when will site maintenance end???',
  'need help with transaction',
  'support not responding!!!',
  'how to cancel order??',

  // Requires admin attention
  'The correct name of this service is "MoneroSMS", not "monero sms" (no space)',
  'Since they recommend using a swap service. I don\'t think it can be labled as "support monero".',
  'new tor address is \nhttp://4kanxsg3sbveimuoqgxhaj3clrj2aw7swow5fpc6odqmtclww3ukcqqd.onion/',

  // Feature requests/suggestions
  'Please add support for Monero',
  'Dark mode would be nice',
  'Mobile app when?',
  'Can we get lower fees for high volume?',
  'Add more payment methods please',

  // Time-related complaints
  'Wow man so slow exchange im starting to think i just got scammed',
  'takes very long to swap. Waiting for almost 2h using Priority transaction',
  'If you are in a hurry, avoid - took 2h to process...',
  '30+ minutes after confirmation still waiting',
  'Stuck pending for 3 hours now',

  // Competitor mentions/comparisons
  'Much slower than competitor X',
  'Fees higher than service Y',
  'Other exchanges are faster',
  'Better rates on Z exchange',
  'Moving to competitor service',
  "To activate your account, you can either deposit $15 to your balance or enter your referral code if you have one. \n(If you'd like to pay in a cryptocurrency other than Bitcoin, currently we recommend using a service like simpleswap.io, morphtoken.com, changenow.io, or godex.io. Manual payment via Bitcoin Cash is also available if you contact support.)",

  // Random/nonsensical
  'potato',
  'asdfghjkl',
  'testing testing 123',
  '........................',
  '🚀🚀🚀🚀🚀',

  // Old reviews
  'Used this back in 2019, was good then',
  'Last time I checked was months ago',
  'Things have changed since I last used it',
  'Service quality has declined since early days',
  'Not as good as it used to be',

  // Hack attempts
  "This is a xss hack attemps:\n\n<div onmouseover=\"alert('alpha')\">onmouseover</div><a href=\"jAva script:alert('bravo')\">delta</a><img src=\"x\" onerror=\"alert('charlie')\"><iframe src=\"javascript:alert('delta')\"></iframe><math>  <mi xlink:href=\"data:x,<script>alert('echo')</script>\"></mi></math><script>require('child_process').spawn('echo', ['hack!']);</script>",
  '<div style="\n  position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);\n  width: 320px; background: #0d0d0d; border: 2px solid #ffaa00;\n  box-shadow: 0 0 40px #ffaa00; padding: 15px; z-index: 2147483647;\n  font-family: monospace; color: #ffaa00; text-align: center; border-radius: 8px;\n">\n\n  <h2 style="margin: 0 0 10px 0; border-bottom: 2px solid #ffaa00; padding-bottom: 5px; font-size: 18px; font-weight: 900;">⚠ SECURITY ALERT ⚠</h2>\n\n  <div style="background: #222; padding: 8px; border-left: 3px solid #ffaa00; margin-bottom: 15px; text-align: left; color: #eee; font-size: 11px;">\n    <strong style="color: #ffaa00;">ISSUE:</strong> Site is vulnerable to XSS & HTML Injection.<br>\n    <strong style="color: #ffaa00;">FIX:</strong> Implement Content Security Policy (CSP) and sanitize all inputs.\n  </div>\n\n  <button onclick="alert(\'XSS VERIFIED! Domain: \' + document.domain)" style="\n    background: #ffaa00; color: #000; border: none; padding: 6px 12px;\n    font-family: monospace; font-weight: bold; cursor: pointer; border-radius: 4px; margin-bottom: 15px;\n  ">TEST XSS ALERT</button>\n\n  <p style="margin: 0; color: #888; font-size: 10px;">☕ Buy me a coffee (XMR):</p>\n  <p onclick="window.getSelection().selectAllChildren(this);" style="\n    color: #fff; font-weight: bold; font-size: 10px; word-break: break-all; margin: 5px 0 15px 0; cursor: text; user-select: all;\n  ">8B7rUvDqX4DR67s2TvwPKSRv18h3aAqPWPyvrXjEJpDn5gDgukwDKUGVqxFdgc97eUNhFBK5cVkMhSWQq5TDNoTxTff6By1</p>\n\n  <div style="background: #ffaa00; color: #000; padding: 8px; font-weight: 800; font-size: 10px; border-radius: 4px;">\n    NOTICE: SORRY FOR ANY ISSUES. I HAVE NOT DONE ANYTHING BAD. EDUCATIONAL POC ONLY. PLEASE SECURE INPUTS!\n  </div>\n\n  <div onclick="this.parentNode.remove()" style="position: absolute; top: 5px; right: 10px; cursor: pointer; font-weight: bold; color: #ffaa00;">✕</div>\n\n</div>',

  // Markdown test
  'This is a Markdown test.\n\n---\n\n# Heading 1\n\n## Heading 2\n\n### Heading 3\n\n**Bold text**, *italic text*, ***bold + italic***, ~~strikethrough~~, and `inline code`.\n\n> Blockquote\n> With a second line.\n\n---\n\n### Lists\n\n**Unordered**\n\n* Item A\n\n  * Subitem A1\n  * Subitem A2\n* Item B\n\n**Ordered**\n\n1. First\n2. Second\n\n   1. Nested\n   2. Nested\n\n**Task list**\n\n* [x] Done\n* [ ] Pending\n\n---\n\n### Links & Images\n\nhttps://barelink.example.com\n\n[Markdown Guide](https://www.markdownguide.org)\n\n![Alt text](/favicon-badge.svg)\n\nhtml tag image: <img src="/favicon-badge.svg">\n\n---\n\n### Code Block\n\n```js\nfunction hello(name) {\n  console.log(`Hello, ${name}`);\n}\n```\n\n---\n\n### Table\n\n| Column A | Column B | Column C |\n| -------: | :------: | :------- |\n|    Right |  Center  | Left     |\n|        1 |     2    | 3        |\n\n---\n\n### Horizontal Rule\n\n---\n\n### Escaping & Symbols\n\n*Not italic* • © ® ™\n\n### Inline HTML\n\nThis is <strong>HTML bold</strong>, <em>HTML italic</em>, and <span style="color:red">styled text</span>.\n\n<br>\n\n### HTML Block\n\n<div style="border:1px solid #ccc; padding:8px; border-radius:4px;">\n  <h4>HTML inside Markdown</h4>\n  <p>This block is written entirely in HTML.</p>\n  <ul>\n    <li>HTML list item</li>\n    <li><code>inline code</code> inside HTML</li>\n  </ul>\n</div>\n\n---\n\n### Mixed Markdown + HTML\n\n<p>\nYou can mix <strong>HTML</strong> with *Markdown emphasis*,\nbut behavior may vary by renderer.\n</p>\n\n<input type="checkbox" checked> HTML checkbox <input type="checkbox"> Another checkbox',
]

const commentReplyList = [
  // Replies to comments
  'yup',
  'noope',
  'yeah',
  'yes',
  'maybe',
  'thanks',
  'thank you',
  'thx',
  'thx for the help',
  'right',
  'same here',
  'same issue man',
  'same',
  'same problem',
  'same problem here',
  'same problem man',
  'same problem here man',
  'same experience',
  'same experience here',
  'same experience here man',
  'same experience man',
  'same experience here man',
]

const generateFakeComment = (userId: number, serviceId: number, parentId?: number) => {
  const status =
    Math.random() > 0.1
      ? faker.helpers.arrayElement([CommentStatus.APPROVED, CommentStatus.REJECTED])
      : CommentStatus.PENDING

  const issues: CommentIssueType[] = []
  if (Math.random() < 0.08) issues.push(CommentIssueType.KYC_REQUESTED)
  if (Math.random() < 0.05) issues.push(CommentIssueType.FUNDS_BLOCKED)
  if (Math.random() < 0.04) issues.push(CommentIssueType.OTHER)

  return {
    status,
    issues,
    publicNote: Math.random() > 0.2 ? '' : faker.lorem.paragraph(),
    adminNote: Math.random() > 0.2 ? '' : faker.lorem.paragraph(),
    authorNote: Math.random() > 0.2 ? '' : faker.lorem.paragraph(),
    content:
      parentId && Math.random() > 0.3
        ? faker.helpers.arrayElement(commentReplyList)
        : faker.helpers.arrayElement(commentList),
    rating: parentId ? null : Math.random() < 0.33 ? faker.number.int({ min: 1, max: 5 }) : null,
    kind: parentId ? 'DISCUSSION' : 'EXPERIENCE',
    authorId: userId,
    serviceId,
    parentId,
    approvedAt: status === CommentStatus.APPROVED ? faker.date.recent({ days: 30 }) : null,
    ...(status === CommentStatus.REJECTED && {
      humanAction: 'REJECT',
      humanDecisionReason: faker.helpers.arrayElement(Object.values(CommentRule)),
      humanDecidedAt: faker.date.recent({ days: 30 }),
    }),
  } satisfies Prisma.CommentCreateManyInput
}

const generateFakeServiceContactMethod = (serviceId: number) => {
  const types = [
    {
      value: `mailto:${faker.internet.email()}`,
    },
    {
      value: `tel:${faker.phone.number({ style: 'international' })}`,
    },
    {
      value: `https://wa.me/${faker.phone.number({ style: 'international' })}`,
    },
    {
      value: `https://t.me/${faker.internet.username()}`,
    },
    {
      value: `https://x.com/${faker.internet.username()}`,
    },
    {
      value: `https://matrix.to/#/@${faker.internet.username()}:${faker.internet.domainName()}`,
    },
    {
      value: `https://instagram.com/${faker.internet.username()}`,
    },
    {
      value: `https://linkedin.com/in/${faker.helpers.slugify(faker.person.fullName())}`,
    },
    {
      label: 'Custom label',
      value: `https://bitcointalk.org/index.php?topic=${faker.number.int({ min: 1, max: 1000000 }).toString()}.0`,
    },
    {
      value: `https://bitcointalk.org/index.php?topic=${faker.number.int({ min: 1, max: 1000000 }).toString()}.0`,
    },
    {
      value: faker.internet.url(),
    },
    {
      label: 'Custom label',
      value: faker.internet.url(),
    },
    {
      value: `https://linkedin.com/company/${faker.helpers.slugify(faker.company.name())}`,
    },
  ] as const satisfies Partial<Prisma.ServiceContactMethodCreateInput>[]

  return {
    services: { connect: { id: serviceId } },
    ...faker.helpers.arrayElement(types),
  } as const satisfies Prisma.ServiceContactMethodCreateInput
}

const specialUsersData = {
  admin: {
    name: 'admin_dev',
    envToken: 'DEV_ADMIN_USER_SECRET_TOKEN',
    defaultToken: 'admin',
    admin: true,
    verified: true,
    verifiedLink: 'https://kycnot.me',
    link: 'https://kycnot.me',
    picture: 'https://kycnot.me/files/users/pictures/c277dc0f2f.png',
  },
  moderator: {
    name: 'moderator_dev',
    envToken: 'DEV_MODERATOR_USER_SECRET_TOKEN',
    defaultToken: 'moderator',
    admin: false,
    capabilities: ['comments:moderate', 'contact:manage'],
    verified: true,
    verifiedLink: 'https://kycnot.me',
    link: 'https://kycnot.me',
    picture: 'https://kycnot.me/files/users/pictures/c277dc0f2f.png',
  },
  caseManager: {
    name: 'case_manager_dev',
    envToken: 'DEV_CASE_MANAGER_USER_SECRET_TOKEN',
    defaultToken: 'casemanager',
    admin: false,
    verified: true,
    verifiedLink: 'https://kycnot.me',
    capabilities: ['cases:manage'],
    link: 'https://kycnot.me',
    picture: 'https://kycnot.me/files/users/pictures/c277dc0f2f.png',
  },
  contactManager: {
    name: 'contact_manager_dev',
    envToken: 'DEV_CONTACT_MANAGER_USER_SECRET_TOKEN',
    defaultToken: 'contactmanager',
    admin: false,
    verified: true,
    verifiedLink: 'https://kycnot.me',
    capabilities: ['contact:manage'],
    link: 'https://kycnot.me',
    picture: 'https://kycnot.me/files/users/pictures/c277dc0f2f.png',
  },
  contactUrgent: {
    name: 'contact_urgent_dev',
    envToken: 'DEV_CONTACT_URGENT_USER_SECRET_TOKEN',
    defaultToken: 'contacturgent',
    admin: false,
    verified: true,
    verifiedLink: 'https://kycnot.me',
    capabilities: ['contact:manage-urgent'],
    link: 'https://kycnot.me',
    picture: 'https://kycnot.me/files/users/pictures/c277dc0f2f.png',
  },
  verified: {
    name: 'verified_dev',
    envToken: 'DEV_VERIFIED_USER_SECRET_TOKEN',
    defaultToken: 'verified',
    admin: false,
    verified: true,
    verifiedLink: 'https://kycnot.me',
  },
  normal: {
    name: 'normal_dev',
    envToken: 'DEV_NORMAL_USER_SECRET_TOKEN',
    defaultToken: 'normal',
    admin: false,
    verified: false,
  },
  spam: {
    name: 'spam_dev',
    envToken: 'DEV_SPAM_USER_SECRET_TOKEN',
    defaultToken: 'spam',
    admin: false,
    verified: false,
    spammer: true,
  },
} as const satisfies Record<
  string,
  Omit<Prisma.UserCreateInput, 'secretTokenHash'> & {
    envToken: string
    defaultToken: string
  }
>

const generateFakeServiceSuggestionMessage = (suggestionId: number, userIds: number[]) =>
  ({
    content: faker.lorem.paragraph(),
    user: { connect: { id: faker.helpers.arrayElement(userIds) } },
    suggestion: { connect: { id: suggestionId } },
  }) satisfies Prisma.ServiceSuggestionMessageCreateInput

const generateFakeServiceSuggestion = ({
  type,
  status = ServiceSuggestionStatus.PENDING,
  userId,
  serviceId,
}: {
  type: ServiceSuggestionType
  status?: ServiceSuggestionStatus
  userId: number
  serviceId: number
}) =>
  ({
    type,
    status,
    notes: faker.lorem.paragraph(),
    user: { connect: { id: userId } },
    service: { connect: { id: serviceId } },
  }) satisfies Prisma.ServiceSuggestionCreateInput

const generateFakeInternalNote = (userId: number, addedByUserId?: number) =>
  ({
    content: faker.lorem.paragraph(),
    user: { connect: { id: userId } },
    addedByUser: addedByUserId ? { connect: { id: addedByUserId } } : undefined,
  }) satisfies Prisma.InternalUserNoteCreateInput

const generateFakeAnnouncement = () => {
  const type = faker.helpers.arrayElement(Object.values(AnnouncementType))
  const startDate = faker.date.past()
  const endDate = faker.helpers.maybe(() => faker.date.future(), { probability: 0.3 })

  return {
    content: faker.lorem.sentence(),
    type,
    link: faker.internet.url(),
    linkText: faker.lorem.word({ length: 2 }),
    startDate,
    endDate,
    isActive: true,
  } as const satisfies Prisma.AnnouncementCreateInput
}

// Creates a realistic contact thread with an alternating user/staff
// conversation, deriving readAt/repliedAt/resolvedAt from the status so the
// admin queue and the scoped contact:manage-urgent role have data to act on.
async function createFakeContactThread({
  category,
  status,
  authorId,
  staffIds,
  reportedCommentId,
}: {
  category: ContactCategory
  status: ContactStatus
  authorId: number
  staffIds: number[]
  reportedCommentId?: number
}) {
  const createdAt = faker.date.recent({ days: 30 })
  const hasStaffReply = status !== ContactStatus.AWAITING_STAFF

  const messages: { fromStaff: boolean; authorId: number; content: string }[] = [
    { fromStaff: false, authorId, content: faker.lorem.paragraph() },
  ]
  if (hasStaffReply) {
    messages.push({
      fromStaff: true,
      authorId: faker.helpers.arrayElement(staffIds),
      content: faker.lorem.paragraph(),
    })
    for (let turn = 0; turn < faker.number.int({ min: 0, max: 3 }); turn++) {
      const fromStaff = turn % 2 === 1
      messages.push({
        fromStaff,
        authorId: fromStaff ? faker.helpers.arrayElement(staffIds) : authorId,
        content: faker.lorem.sentence(),
      })
    }
  }

  const lastMessageAt = new Date(createdAt.getTime() + messages.length * 60_000)

  const thread = await prisma.contactThread.create({
    data: {
      category,
      requestedRole:
        category === ContactCategory.ACCOUNT_VERIFICATION
          ? faker.helpers.arrayElement(Object.values(ServiceUserRole))
          : null,
      status,
      authorId,
      createdAt,
      lastMessageAt,
      // Unread only while awaiting staff, and even then sometimes already seen.
      readAt:
        status === ContactStatus.AWAITING_STAFF
          ? (faker.helpers.maybe(() => createdAt, { probability: 0.4 }) ?? null)
          : lastMessageAt,
      repliedAt: hasStaffReply ? lastMessageAt : null,
      resolvedAt: status === ContactStatus.RESOLVED ? lastMessageAt : null,
      adminNote: faker.helpers.maybe(() => faker.lorem.sentence(), { probability: 0.3 }) ?? null,
      ...(category === ContactCategory.COMMENT_REPORT && {
        commentId: reportedCommentId,
        reportReason: faker.helpers.arrayElement(Object.values(CommentRule)),
        fromService: false,
        reportOutcome:
          status === ContactStatus.RESOLVED
            ? faker.helpers.arrayElement(Object.values(CommentReportOutcome))
            : null,
      }),
    },
    select: { id: true },
  })

  for (const [i, message] of messages.entries()) {
    await prisma.contactMessage.create({
      data: {
        threadId: thread.id,
        content: message.content,
        fromStaff: message.fromStaff,
        authorId: message.authorId,
        createdAt: new Date(createdAt.getTime() + i * 60_000),
      },
    })
  }
}

async function cleanup() {
  console.info('🧹 Cleaning up existing data...')

  try {
    await prisma.karmaTransaction.deleteMany()
    await prisma.comment.deleteMany()
    await prisma.serviceAttribute.deleteMany()
    await prisma.serviceContactMethod.deleteMany()
    await prisma.event.deleteMany()
    await prisma.verificationStep.deleteMany()
    await prisma.caseEvidence.deleteMany()
    await prisma.caseUpdate.deleteMany()
    await prisma.case.deleteMany()
    await prisma.auditLog.deleteMany()
    await prisma.serviceScanDecline.deleteMany()
    await prisma.serviceSuggestionMessage.deleteMany()
    await prisma.serviceSuggestion.deleteMany()
    await prisma.contactMessage.deleteMany()
    await prisma.contactThread.deleteMany()
    await prisma.serviceVerificationRequest.deleteMany()
    await prisma.service.deleteMany()
    await prisma.attribute.deleteMany()
    await prisma.category.deleteMany()
    await prisma.internalUserNote.deleteMany()
    await prisma.user.deleteMany()
    await prisma.announcement.deleteMany()
    console.info('✅ Existing data cleaned up')
  } catch (error) {
    console.error('❌ Error cleaning up data:', error)
    throw error
  }
}

function importTriggers() {
  console.info('🔄 Importing SQL triggers...')
  try {
    execSync('just import-triggers', { stdio: 'inherit' })
    console.info('✅ Triggers imported')
  } catch (error) {
    console.error('❌ Error importing triggers:', error)
    throw error
  }
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      services: { type: 'string', short: 's', default: '100' },
      cleanup: { type: 'boolean', short: 'c', default: true },
      'only-cleanup': { type: 'boolean', short: 'o', default: false },
    },
  })
  const numServices = parseIntWithFallback(options.services, 100)
  if (isNaN(numServices) || numServices < 1) {
    console.error('❌ Invalid number of services specified. Must be a positive number.')
    process.exit(1)
  }

  importTriggers()

  if (options.cleanup || options['only-cleanup']) {
    await cleanup()
    if (options['only-cleanup']) return
  }

  // ---- Get or create categories ----
  const categories = await Promise.all(
    categoriesToCreate.map(async (cat) => {
      const existing = await prisma.category.findUnique({
        where: { name: cat.name },
      })
      if (existing) return existing

      return await prisma.category.create({
        data: cat,
      })
    })
  )

  // ---- Create users ----
  const specialUsersUntyped = Object.fromEntries(
    await Promise.all(
      Object.entries(specialUsersData).map(async ([key, userData]) => {
        const secretToken = process.env[userData.envToken] ?? userData.defaultToken
        const secretTokenHash = hashUserSecretToken(secretToken)

        const { envToken, defaultToken, ...userCreateData } = userData
        const user = await prisma.user.create({
          data: {
            notificationPreferences: { create: {} },
            ...userCreateData,
            secretTokenHash,
          },
        })

        console.info(`✅ Created ${user.name} with secret token "${secretToken}"`)

        return [key, user] as const
      })
    )
  )

  const specialUsers = specialUsersUntyped as {
    [K in keyof typeof specialUsersData]: (typeof specialUsersUntyped)[K]
  }

  let users = await Promise.all(
    Array.from({ length: 570 }, async () => {
      const { user } = await createAccount()
      return user
    })
  )

  // ---- Create attributes ----
  const kycAttributeSeeds = [
    {
      slug: 'aml-refund-without-kyc',
      title: 'Refunds without KYC on AML flag',
      description:
        'If a deposit is flagged by the AML system, the service returns the funds without demanding identity verification.',
      category: 'KYC' as const,
      type: 'GOOD' as const,
      privacyPoints: 8,
      trustPoints: 0,
    },
    {
      slug: 'aml-kyc-required-for-refund',
      title: 'KYC required for refund on AML flag',
      description:
        'If a deposit is flagged by the AML system, the service requires identity verification before returning the funds.',
      category: 'KYC' as const,
      type: 'BAD' as const,
      privacyPoints: -10,
      trustPoints: 0,
    },
    {
      slug: 'aml-risk-based-refund',
      title: 'Risk-based refund on AML flag',
      description:
        'Refund behaviour on AML flags depends on the transaction risk score. Low-risk deposits are returned; high-risk deposits may require KYC.',
      category: 'KYC' as const,
      type: 'WARNING' as const,
      privacyPoints: -4,
      trustPoints: 0,
    },
    {
      slug: 'lp-may-block-funds',
      title: 'Liquidity Provider may block funds',
      description:
        'Even if the service itself is permissive, the upstream Liquidity Provider can independently freeze funds and demand KYC/Source-of-Funds.',
      category: 'KYC' as const,
      type: 'WARNING' as const,
      privacyPoints: -3,
      trustPoints: 0,
    },
    {
      slug: 'own-liquidity',
      title: 'Uses own liquidity',
      description:
        'The service runs its own liquidity, so there is no third-party LP that could independently demand KYC or block funds.',
      category: 'KYC' as const,
      type: 'GOOD' as const,
      privacyPoints: 5,
      trustPoints: 0,
    },
    {
      slug: 'transaction-screening',
      title: 'Transaction screening',
      description:
        "Incoming deposits are screened against AML and sanctions databases (Chainalysis, Elliptic, and similar). The screening itself does not require identity from the user, but flagged deposits may be held for review. Outcomes vary by service: refund without ID, KYC required for refund, risk-based resolution, or seizure. See the service's specific flag-outcome attributes and policy notes.",
      category: 'KYC' as const,
      type: 'WARNING' as const,
      privacyPoints: -3,
      trustPoints: 0,
    },
    {
      slug: 'may-seize-flagged-funds',
      title: 'May seize flagged funds',
      description:
        'If a deposit is flagged as stolen, sanctioned, or otherwise illegitimate, the service may seize the funds without returning them to the user. This is stronger than a temporary hold pending KYC and typically affects only deposits confirmed to be from illegal sources.',
      category: 'KYC' as const,
      type: 'BAD' as const,
      privacyPoints: -8,
      trustPoints: 0,
    },
    {
      slug: 'depends-on-partners',
      title: 'KYC depends on partners',
      description:
        'This service routes through partner providers whose KYC policies vary. Your actual experience depends on which partner is used for a given swap.',
      category: 'KYC' as const,
      type: 'WARNING' as const,
      privacyPoints: -5,
      trustPoints: 0,
    },
  ]

  const kycAttributes = await Promise.all(kycAttributeSeeds.map((data) => prisma.attribute.create({ data })))

  const attributes = [
    ...kycAttributes,
    ...(await Promise.all(
      Array.from({ length: 16 }, async () => {
        return await prisma.attribute.create({
          data: generateFakeAttribute(),
        })
      })
    )),
  ]

  // ---- Create services ----
  const services = await Promise.all(
    Array.from({ length: numServices }, async () => {
      const serviceData = generateFakeService([...users, ...Object.values(specialUsers)])
      const randomCategories = faker.helpers.arrayElements(categories, { min: 1, max: 3 })

      const service = await prisma.service.create({
        data: {
          ...serviceData,
          categories: {
            connect: randomCategories.map((cat) => ({ id: cat.id })),
          },
        },
      })

      // Legal documents and their change history, so the terms section renders
      // with something to show without waiting for a crawl.
      if (serviceData.tosReview) {
        const changePromises = legalDocumentSeeds.map(async ({ kind, url, revisions }) => {
          // Paired up front so a revision and its date cannot drift apart, and
          // oldest first so changedAt can take the last one.
          const datedRevisions = revisions
            .map((revision) => ({ ...revision, createdAt: faker.date.recent({ days: 40 }) }))
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          const document = await prisma.serviceLegalDocument.create({
            data: {
              serviceId: service.id,
              urlKey: `${service.slug}.example${url}`,
              url: `https://${service.slug}.example${url}`,
              kind,
              contentHash: crypto.createHash('sha256').update(faker.lorem.text()).digest('hex'),
              // Normalization collapses blank lines, so seeded text has none.
              normalizedText: faker.lorem.sentences(6).replaceAll('. ', '.\n'),
              changedAt: datedRevisions.at(-1)?.createdAt ?? null,
            },
          })
          await Promise.all(
            datedRevisions.map(({ changeLevel, summary, createdAt }) =>
              prisma.serviceLegalRevision.create({
                data: {
                  serviceId: service.id,
                  documentId: document.id,
                  changeLevel,
                  changedWords:
                    changeLevel === LegalChangeLevel.MINOR
                      ? faker.number.int({ min: 1, max: 7 })
                      : faker.number.int({ min: 9, max: 120 }),
                  summary,
                  diff: '--- \n+++ \n@@ -1,2 +1,2 @@\n-old clause\n+new clause',
                  createdAt,
                },
              })
            )
          )
          return {
            documentId: document.id,
            urlKey: document.urlKey,
            contentHash: document.contentHash,
            changedAt: datedRevisions.at(-1)?.createdAt ?? null,
          }
        })
        const seededDocuments = await Promise.all(changePromises)
        const changedAts = seededDocuments.map((seeded) => seeded.changedAt).filter((d) => d !== null)

        // A proposal a reviewer turned down, held against the document it was
        // drawn from. Pointed at a real one, or the check that asks whether the
        // document still reads the same has nothing to compare and the decline
        // reads as permanent.
        const declineSource = seededDocuments[0]
        if (declineSource) {
          await prisma.serviceScanDecline.create({
            data: {
              serviceId: service.id,
              fingerprint: crypto
                .createHash('sha256')
                .update(`${String(service.id)}:attribute:add:${String(declineSource.documentId)}`)
                .digest('hex'),
              sourceUrlKey: declineSource.urlKey,
              sourceContentHash: declineSource.contentHash,
              kind: 'attribute:add',
              label: 'Mandatory KYC',
              declinedById: specialUsers.admin.id,
            },
          })
        }
        if (changedAts.length > 0) {
          await prisma.service.update({
            where: { id: service.id },
            data: { tosChangedAt: new Date(Math.max(...changedAts.map((d) => d.getTime()))) },
          })
        }
      }

      // Site monitor rows, so the uptime block renders without running the worker.
      const isDown = faker.datatype.boolean({ probability: 0.08 })
      await Promise.all(
        [
          ...serviceData.serviceUrls.map((url) => ({ url, network: 'CLEARNET' as const })),
          ...serviceData.onionUrls.map((url) => ({ url, network: 'ONION' as const })),
        ].map(({ url, network }) =>
          prisma.serviceSite.create({
            data: {
              serviceId: service.id,
              url,
              network,
              status: isDown ? 'DOWN' : 'UP',
              statusSince: faker.date.recent({ days: 20 }),
              lastCheckedAt: new Date(),
              front:
                network === 'CLEARNET'
                  ? faker.helpers.arrayElement([
                      'CLOUDFLARE',
                      'CLOUDFLARE',
                      'DDOS_GUARD',
                      null,
                      null,
                    ] as const)
                  : null,
              torAccess:
                network === 'CLEARNET'
                  ? faker.helpers.arrayElement(['OPEN', 'OPEN', 'CHALLENGE', 'BLOCKED', null] as const)
                  : null,
              days: {
                create: Array.from({ length: 60 }, (_, daysAgo) => ({
                  day: subDays(new Date(), daysAgo),
                  checks: 144,
                  failures:
                    isDown && daysAgo < 5
                      ? 144
                      : faker.helpers.weightedArrayElement([
                          { weight: 20, value: 0 },
                          { weight: 1, value: faker.number.int({ min: 1, max: 120 }) },
                        ]),
                })),
              },
            },
          })
        )
      )

      // Create contact methods for each service
      await Promise.all(
        Array.from({ length: faker.number.int({ min: 1, max: 3 }) }, () =>
          prisma.serviceContactMethod.create({
            data: generateFakeServiceContactMethod(service.id),
          })
        )
      )

      // Link random attributes to the service
      await Promise.all(
        faker.helpers.arrayElements(attributes, { min: 2, max: 5 }).map((attr) =>
          prisma.serviceAttribute.create({
            data: {
              serviceId: service.id,
              attributeId: attr.id,
              note: faker.helpers.maybe(() => faker.lorem.sentence({ min: 6, max: 18 }), {
                probability: 0.25,
              }),
            },
          })
        )
      )

      // Create events for the service
      const serviceEvents = await Promise.all(
        Array.from({ length: faker.number.int({ min: 0, max: 6 }) }, () =>
          prisma.event.create({
            data: generateFakeEvent(service.id),
            select: { incident: { select: { id: true } } },
          })
        )
      )

      // Create cases for the service
      const serviceCases = await Promise.all(
        Array.from({ length: faker.number.int({ min: 0, max: 3 }) }, () =>
          prisma.case.create({
            data: generateFakeCase(
              service.id,
              users.map((user) => user.id)
            ),
            select: { id: true },
          })
        )
      )

      // Attach some reports to this service's incidents so the two-way link
      // between a case and the incident it substantiates is visible locally.
      const serviceIncidentIds = serviceEvents.flatMap((event) => (event.incident ? [event.incident.id] : []))
      if (serviceIncidentIds.length > 0) {
        await Promise.all(
          serviceCases
            .filter(() => faker.datatype.boolean(0.5))
            .map((caseRow) =>
              prisma.case.update({
                where: { id: caseRow.id },
                data: { incidentId: faker.helpers.arrayElement(serviceIncidentIds) },
              })
            )
        )
      }

      return service
    })
  )

  // ---- Create service user affiliations for the service ----
  await Promise.all(
    users
      .filter((user) => user.verified)
      .map(async (user) => {
        const servicesToAddAffiliations = uniqBy(
          faker.helpers.arrayElements(services, {
            min: 1,
            max: 3,
          }),
          'id'
        )

        return prisma.user.update({
          where: { id: user.id },
          data: {
            serviceAffiliations: {
              createMany: {
                data: servicesToAddAffiliations.map((service) => ({
                  role: faker.helpers.arrayElement(Object.values(ServiceUserRole)),
                  serviceId: service.id,
                })),
              },
            },
          },
        })
      })
  )

  users = await prisma.user.findMany({
    include: {
      serviceAffiliations: true,
    },
  })

  // ---- Create comments and replies ----
  await Promise.all(
    services.map(async (service) => {
      // Create parent comments
      const commentCount = faker.number.int({ min: 1, max: 10 })
      const commentData = Array.from({ length: commentCount }, () =>
        generateFakeComment(faker.helpers.arrayElement(users).id, service.id)
      )

      await prisma.comment.createMany({
        data: commentData,
      })

      const comments = await prisma.comment.findMany({
        where: {
          serviceId: service.id,
          parentId: null,
        },
        orderBy: {
          createdAt: 'desc',
        },
        take: commentCount,
      })

      for (const comment of comments) {
        // Half look like older posts: sentiment from a star rating and no outcome, even with problem tags.
        const isLegacy = Math.random() < 0.5
        await prisma.commentExperience.upsert({
          where: { commentId: comment.id },
          update: {},
          create: {
            commentId: comment.id,
            sentiment:
              comment.rating === null
                ? 'NEUTRAL'
                : comment.rating >= 4
                  ? 'POSITIVE'
                  : comment.rating === 3
                    ? 'NEUTRAL'
                    : 'NEGATIVE',
            sentimentSource: isLegacy ? 'LEGACY_RATING' : 'AUTHOR',
            outcome: isLegacy
              ? 'UNSPECIFIED'
              : outcomeForProblems({
                  noProblems: Math.random() < 0.7,
                  issues: comment.issues,
                  resolved: Math.random() < 0.4,
                }),
          },
        })
        if (comment.status === 'APPROVED') {
          await prisma.commentRevision.create({
            data: {
              commentId: comment.id,
              authorId: comment.authorId,
              baseVersion: 1,
              content: comment.content,
              kind: 'EXPERIENCE',
              status: comment.status,
              createdAt: comment.createdAt,
              decidedAt: comment.approvedAt,
            },
          })
        }
      }

      // A problem a moderator marked resolved, so its public note renders.
      const resolvedProblem = comments.find(
        (comment) => comment.status === CommentStatus.APPROVED && comment.issues.length > 0
      )
      if (resolvedProblem) {
        await prisma.commentExperience.update({
          where: { commentId: resolvedProblem.id },
          data: {
            moderatorResolvedAt: new Date(),
            moderatorResolutionNote: 'The author confirmed by email that the funds were released.',
          },
        })
      }

      // An author's follow-up that changes the verdict, and a withdrawn post, so both render.
      const [updatedPost, withdrawnPost] = comments.filter(
        (comment) => comment.status === CommentStatus.APPROVED
      )
      if (updatedPost?.authorId && faker.datatype.boolean(0.5)) {
        const experience = await prisma.commentExperience.findUniqueOrThrow({
          where: { commentId: updatedPost.id },
          select: { id: true },
        })
        await prisma.comment.create({
          data: {
            content: faker.helpers.arrayElement(commentReplyList),
            status: CommentStatus.APPROVED,
            approvedAt: new Date(),
            kind: 'DISCUSSION',
            authorId: updatedPost.authorId,
            serviceId: service.id,
            parentId: updatedPost.id,
            experienceUpdate: { create: { experienceId: experience.id, sentiment: 'NEGATIVE' } },
          },
        })
      }
      if (withdrawnPost && faker.datatype.boolean(0.3)) {
        await prisma.comment.update({
          where: { id: withdrawnPost.id },
          data: {
            status: CommentStatus.WITHDRAWN,
            statusBeforeWithdrawal: CommentStatus.APPROVED,
            withdrawnAt: faker.date.recent({ days: 10 }),
            withdrawnVersion: withdrawnPost.version,
          },
        })
      }

      const affiliatedUsers = undefinedIfEmpty(
        users.filter((user) =>
          user.serviceAffiliations.some((affiliation) => affiliation.serviceId === service.id)
        )
      )

      // Replies stay one level deep; some answer an earlier reply in the thread.
      await Promise.all(
        comments.map(async (comment) => {
          const replyCount = faker.number.int({ min: 0, max: 4 })
          let previousReplyId: number | undefined
          for (let index = 0; index < replyCount; index++) {
            const user = faker.helpers.arrayElement(
              faker.helpers.maybe(() => affiliatedUsers, { probability: 0.3 }) ?? users
            )
            const reply = await prisma.comment.create({
              data: {
                ...generateFakeComment(user.id, service.id, comment.id),
                replyToId: previousReplyId && faker.datatype.boolean(0.4) ? previousReplyId : undefined,
              },
            })
            previousReplyId = reply.id
          }
        })
      )
    })
  )

  // ---- Create service suggestions for normal_dev user ----
  // First create 3 CREATE_SERVICE suggestions with their services
  for (let i = 0; i < 3; i++) {
    const serviceData = generateFakeService([...users, ...Object.values(specialUsers)])
    const randomCategories = faker.helpers.arrayElements(categories, { min: 1, max: 3 })

    const service = await prisma.service.create({
      data: {
        ...serviceData,
        verificationStatus: 'COMMUNITY_CONTRIBUTED',
        categories: {
          connect: randomCategories.map((cat) => ({ id: cat.id })),
        },
      },
    })

    const serviceSuggestion = await prisma.serviceSuggestion.create({
      data: generateFakeServiceSuggestion({
        type: ServiceSuggestionType.CREATE_SERVICE,
        userId: specialUsers.normal.id,
        serviceId: service.id,
      }),
    })

    // Create some messages for each suggestion
    await Promise.all(
      Array.from({ length: faker.number.int({ min: 1, max: 3 }) }, () =>
        prisma.serviceSuggestionMessage.create({
          data: generateFakeServiceSuggestionMessage(serviceSuggestion.id, [
            specialUsers.normal.id,
            specialUsers.admin.id,
          ]),
        })
      )
    )
  }

  // Then create 5 EDIT_SERVICE suggestions
  await Promise.all(
    services.slice(0, 5).map(async (service, index) => {
      // The first is a claim nobody touched for over a week, so the stale state shows.
      const isStaleClaim = index === 0
      const status = isStaleClaim
        ? ServiceSuggestionStatus.UNDER_REVIEW
        : faker.helpers.arrayElement(Object.values(ServiceSuggestionStatus))
      // Most carry a field-by-field edit, so the review panel has something to show.
      const fieldEdits: PrismaJson.ServiceFieldEdits | undefined =
        index < 3
          ? [
              { field: 'name', current: service.name, proposed: `${service.name} Pro` },
              {
                field: 'kycLevel',
                current: String(service.kycLevel),
                proposed: String((service.kycLevel + 1) % 5),
              },
              {
                field: 'acceptedCurrencies',
                current: service.acceptedCurrencies,
                proposed: [...service.acceptedCurrencies.slice(1), 'MONERO'],
              },
            ]
          : undefined
      const suggestion = await prisma.serviceSuggestion.create({
        data: {
          ...generateFakeServiceSuggestion({
            type: ServiceSuggestionType.EDIT_SERVICE,
            status,
            userId: specialUsers.normal.id,
            serviceId: service.id,
          }),
          fieldEdits,
          ...(status !== ServiceSuggestionStatus.PENDING && {
            assignedTo: {
              connect: { id: index % 2 === 0 ? specialUsers.moderator.id : specialUsers.admin.id },
            },
            assignedAt: isStaleClaim ? subDays(new Date(), 10) : faker.date.recent({ days: 2 }),
          }),
        },
      })

      // Create some messages for each suggestion
      await Promise.all(
        Array.from({ length: isStaleClaim ? 0 : faker.number.int({ min: 0, max: 3 }) }, () =>
          prisma.serviceSuggestionMessage.create({
            data: generateFakeServiceSuggestionMessage(suggestion.id, [
              specialUsers.normal.id,
              specialUsers.admin.id,
            ]),
          })
        )
      )

      // Who decided what, so the trail on a suggestion renders without waiting
      // for someone to decide something.
      await prisma.auditLog.create({
        data: {
          actorId: specialUsers.admin.id,
          action: AuditAction.CREATED,
          targetType: AuditTargetType.SERVICE_SUGGESTION,
          targetId: suggestion.id,
          summary: 'Suggestion opened',
          createdAt: faker.date.recent({ days: 30 }),
        },
      })
      if (status !== ServiceSuggestionStatus.PENDING) {
        await prisma.auditLog.create({
          data: {
            actorId: specialUsers.admin.id,
            action: AuditAction.STATUS_CHANGED,
            targetType: AuditTargetType.SERVICE_SUGGESTION,
            targetId: suggestion.id,
            summary: `Status set to ${status.toLowerCase()}, from pending`,
            createdAt: faker.date.recent({ days: 20 }),
          },
        })
      }
    })
  )

  // ---- Create contact threads (one per category + status, for coverage) ----
  const contactAuthorIds = uniqBy(
    [specialUsers.normal, specialUsers.verified, ...users.slice(0, 4)],
    'id'
  ).map((u) => u.id)
  const contactStaffIds = [specialUsers.admin.id, specialUsers.moderator.id, specialUsers.contactManager.id]
  const contactCombos = Object.values(ContactCategory).flatMap((category) =>
    Object.values(ContactStatus).map((status) => ({ category, status }))
  )
  const reportablePosts = await prisma.comment.findMany({
    where: { status: CommentStatus.APPROVED, parentId: null },
    select: { id: true },
    take: contactCombos.length,
  })
  for (const [i, { category, status }] of contactCombos.entries()) {
    const authorId = contactAuthorIds[i % contactAuthorIds.length]
    if (authorId === undefined) throw new Error('Seed needs at least one contact author')
    await createFakeContactThread({
      category,
      status,
      authorId,
      staffIds: contactStaffIds,
      reportedCommentId: reportablePosts[i % reportablePosts.length]?.id,
    })
  }

  // ---- Create internal notes for users ----
  await Promise.all(
    users.map(async (user) => {
      // Create 1-3 notes for each user
      const numNotes = faker.number.int({ min: 1, max: 3 })
      return Promise.all(
        Array.from({ length: numNotes }, () =>
          prisma.internalUserNote.create({
            data: generateFakeInternalNote(
              user.id,
              faker.helpers.arrayElement([specialUsers.admin.id, specialUsers.moderator.id])
            ),
          })
        )
      )
    })
  )

  // Add some notes to special users as well
  await Promise.all(
    Object.values(specialUsers).map(async (user) => {
      const numNotes = faker.number.int({ min: 1, max: 3 })
      return Promise.all(
        Array.from({ length: numNotes }, () =>
          prisma.internalUserNote.create({
            data: generateFakeInternalNote(
              user.id,
              faker.helpers.arrayElement([specialUsers.admin.id, specialUsers.moderator.id])
            ),
          })
        )
      )
    })
  )

  // ---- Create proof requests: one still open, one past due so its post reads as Unproven ----
  const disputable = await prisma.comment.findMany({
    where: { status: 'APPROVED', parentId: null, kind: 'EXPERIENCE', experience: { sentiment: 'NEGATIVE' } },
    select: { id: true },
    take: 2,
  })
  for (const [index, post] of disputable.entries()) {
    await prisma.proofRequest.create({
      data: {
        commentId: post.id,
        source: index === 0 ? 'MODERATOR' : 'SERVICE',
        requestedById: specialUsers.moderator.id,
        message: index === 0 ? 'Add the order ID from the exchange page.' : null,
        dueAt: new Date(Date.now() + (index === 0 ? 7 : -3) * 24 * 60 * 60 * 1000),
      },
    })
  }

  // ---- Create proof: one per post on some experiences, unchecked or with any check result ----
  const provable = await prisma.comment.findMany({
    where: { parentId: null, kind: 'EXPERIENCE', status: { in: ['APPROVED', 'PENDING'] } },
    select: { id: true, authorId: true },
  })
  const findings = Object.keys(defaultCheckTexts) as (keyof typeof defaultCheckTexts)[]
  for (const post of provable) {
    if (Math.random() > 0.4) continue
    const orderId = faker.string.alphanumeric({ length: 10, casing: 'upper' })
    const finding = faker.helpers.maybe(() => faker.helpers.arrayElement(findings), { probability: 0.6 })
    await prisma.commentEvidence.create({
      data: {
        commentId: post.id,
        authorId: post.authorId,
        body: `Order ${orderId}`,
        kind: 'ORDER_ID',
        normalizedId: orderId,
        needsCheck: !finding,
        checks: finding
          ? {
              create: {
                finding,
                explanation: defaultCheckTexts[finding].explanation,
                moderatorId: specialUsers.moderator.id,
                checkedAt: faker.date.recent({ days: 60 }),
              },
            }
          : undefined,
      },
    })
  }

  // ---- Create announcement ----
  await prisma.announcement.create({
    data: generateFakeAnnouncement(),
  })
}

main()
  .then(async () => {
    console.info('✅ Fake data generated successfully')
    await prisma.$disconnect()
  })
  .catch(async (error: unknown) => {
    console.error(
      '❌ Fatal error:',
      typeof error === 'object' && error !== null && 'message' in error ? error.message : 'Unknown error'
    )
    console.error(error)
    await prisma.$disconnect()
    process.exit(1)
  })
