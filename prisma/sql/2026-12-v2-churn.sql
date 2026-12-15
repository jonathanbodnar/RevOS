-- RevOS 2.0: churn (December 2026). Cancellations run by Premiere Wellness,
-- patients marked inactive when their last plan ends, the churn report, and
-- the anomaly queue.
--
-- Run this ONCE on each database (Dev, then production) BEFORE the branch is
-- deployed there (Prisma selects every column, so the code fails without it).
-- It only ADDS things: 2 nullable columns on "Customer" ("autoInactiveAt",
-- "activeSetByPersonAt"), 4 tables ("CancellationRequest",
-- "CancellationImport", "Anomaly", "ChurnSettings"), their indexes and 2
-- foreign keys. Nothing is dropped, renamed or changed, and no existing row
-- is touched. It runs as one transaction: if any line fails, nothing is
-- applied. If a lock can't be had within 5 seconds it stops (nothing
-- applied); run it again when the app is quieter.
--
-- Generated with `prisma migrate diff` from main's schema to this branch's
-- schema.

BEGIN;

-- Give up rather than queue behind a long-running query (and block the app).
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "activeSetByPersonAt" TIMESTAMP(3),
ADD COLUMN     "autoInactiveAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CancellationRequest" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT,
    "customerId" TEXT NOT NULL,
    "subscriptionIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "scheduleIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reason" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "writtenNoticeOn" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "outcome" TEXT,
    "refundDecision" TEXT,
    "refundCents" INTEGER,
    "cancelledPlans" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "saveAttemptAt" TIMESTAMP(3),
    "saveLeadId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'clinic',
    "requestedById" TEXT,
    "importId" TEXT,
    "importKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CancellationRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CancellationImport" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "fileName" TEXT,
    "createdById" TEXT,
    "rowsTotal" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "unmatched" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB,
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CancellationImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Anomaly" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetKey" TEXT NOT NULL,
    "clinicId" TEXT,
    "customerId" TEXT,
    "title" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "href" TEXT NOT NULL,
    "since" TIMESTAMP(3) NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "snoozedUntil" TIMESTAMP(3),
    "note" TEXT,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clearedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Anomaly_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChurnSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "autoInactive" BOOLEAN NOT NULL DEFAULT true,
    "failedUnresolvedDays" INTEGER NOT NULL DEFAULT 7,
    "pushNoCardDays" INTEGER NOT NULL DEFAULT 3,
    "rmrToleranceDays" INTEGER NOT NULL DEFAULT 5,
    "cancelOpenDays" INTEGER NOT NULL DEFAULT 3,
    "cardNoPlanDays" INTEGER NOT NULL DEFAULT 7,
    "lookbackDays" INTEGER NOT NULL DEFAULT 120,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChurnSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CancellationRequest_importKey_key" ON "CancellationRequest"("importKey");

-- CreateIndex
CREATE INDEX "CancellationRequest_status_idx" ON "CancellationRequest"("status");

-- CreateIndex
CREATE INDEX "CancellationRequest_customerId_idx" ON "CancellationRequest"("customerId");

-- CreateIndex
CREATE INDEX "CancellationRequest_clinicId_receivedAt_idx" ON "CancellationRequest"("clinicId", "receivedAt");

-- CreateIndex
CREATE INDEX "CancellationRequest_importId_idx" ON "CancellationRequest"("importId");

-- CreateIndex
CREATE INDEX "CancellationImport_clinicId_createdAt_idx" ON "CancellationImport"("clinicId", "createdAt");

-- CreateIndex
CREATE INDEX "Anomaly_status_idx" ON "Anomaly"("status");

-- CreateIndex
CREATE INDEX "Anomaly_customerId_idx" ON "Anomaly"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Anomaly_kind_targetKey_key" ON "Anomaly"("kind", "targetKey");

-- AddForeignKey
ALTER TABLE "CancellationRequest" ADD CONSTRAINT "CancellationRequest_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationRequest" ADD CONSTRAINT "CancellationRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;

-- Check (should list 4 tables and 2 columns):
-- SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('CancellationRequest', 'CancellationImport', 'Anomaly', 'ChurnSettings');
-- SELECT column_name FROM information_schema.columns WHERE table_name = 'Customer' AND column_name IN ('autoInactiveAt', 'activeSetByPersonAt');
