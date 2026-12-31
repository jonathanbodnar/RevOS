-- Disputes: card chargebacks Fortis reports, one row per case, matched to
-- the RevOS charge (src/lib/disputes/fortis-sync.ts, docs/disputes.md).
-- Run on each database (production AND Dev) BEFORE deploying: the patient
-- page and the flows cron read this table. Additive only: one new table.
-- Safe to run again (IF NOT EXISTS; existing constraints are left alone).

BEGIN;

-- CreateTable
CREATE TABLE IF NOT EXISTS "Dispute" (
    "id" TEXT NOT NULL,
    "caseNumber" TEXT NOT NULL,
    "orderNumber" TEXT,
    "fortisTransactionId" TEXT,
    "chargeId" TEXT,
    "customerId" TEXT,
    "clinicId" TEXT,
    "last4" TEXT,
    "cardBrand" TEXT,
    "amountCents" INTEGER NOT NULL,
    "reason" TEXT,
    "status" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL DEFAULT 1,
    "transactionOn" TIMESTAMP(3),
    "receivedOn" TIMESTAMP(3),
    "matchedBy" TEXT NOT NULL DEFAULT 'none',
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "statusChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "alertedAt" TIMESTAMP(3),
    "notes" TEXT,
    "handledById" TEXT,
    "handledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Dispute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Dispute_caseNumber_key" ON "Dispute"("caseNumber");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Dispute_customerId_idx" ON "Dispute"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Dispute_chargeId_idx" ON "Dispute"("chargeId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Dispute_clinicId_idx" ON "Dispute"("clinicId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Dispute_status_idx" ON "Dispute"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Dispute_orderNumber_idx" ON "Dispute"("orderNumber");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_chargeId_fkey" FOREIGN KEY ("chargeId") REFERENCES "Charge"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;


COMMIT;
