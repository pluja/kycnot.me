import { ServiceVisibility } from '@prisma/client'

import { prisma } from '../prisma'

import { getSupportedProviderSlugs } from './supportedProviders'

export async function getComparedExchanges() {
  const slugs = await getSupportedProviderSlugs()
  if (slugs.size === 0) return []

  return prisma.service.findMany({
    where: { slug: { in: [...slugs] }, serviceVisibility: ServiceVisibility.PUBLIC },
    select: { slug: true, name: true, imageUrl: true },
    orderBy: [{ overallScore: 'desc' }, { name: 'asc' }],
  })
}

export type ComparedExchange = Awaited<ReturnType<typeof getComparedExchanges>>[number]
