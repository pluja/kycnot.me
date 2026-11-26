-- CreateEnum
CREATE TYPE "SiteNetwork" AS ENUM ('CLEARNET', 'ONION');

-- CreateEnum
CREATE TYPE "SiteStatus" AS ENUM ('UNKNOWN', 'UP', 'DOWN');

-- CreateEnum
CREATE TYPE "SiteFront" AS ENUM ('CLOUDFLARE', 'DDOS_GUARD');

-- CreateEnum
CREATE TYPE "SiteTorAccess" AS ENUM ('OPEN', 'CHALLENGE', 'BLOCKED');

-- CreateTable
CREATE TABLE "ServiceSite" (
    "id" SERIAL NOT NULL,
    "serviceId" INTEGER NOT NULL,
    "url" TEXT NOT NULL,
    "network" "SiteNetwork" NOT NULL,
    "status" "SiteStatus" NOT NULL DEFAULT 'UNKNOWN',
    "statusSince" TIMESTAMP(3),
    "failedRounds" INTEGER NOT NULL DEFAULT 0,
    "lastCheckedAt" TIMESTAMP(3),
    "front" "SiteFront",
    "botWall" BOOLEAN NOT NULL DEFAULT false,
    "torAccess" "SiteTorAccess",
    "torCheckedAt" TIMESTAMP(3),
    "announcedOnion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceSite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceSiteDay" (
    "siteId" INTEGER NOT NULL,
    "day" DATE NOT NULL,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ServiceSiteDay_pkey" PRIMARY KEY ("siteId","day")
);

-- CreateIndex
CREATE INDEX "ServiceSite_status_idx" ON "ServiceSite"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceSite_serviceId_url_key" ON "ServiceSite"("serviceId", "url");

-- AddForeignKey
ALTER TABLE "ServiceSite" ADD CONSTRAINT "ServiceSite_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceSiteDay" ADD CONSTRAINT "ServiceSiteDay_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "ServiceSite"("id") ON DELETE CASCADE ON UPDATE CASCADE;

