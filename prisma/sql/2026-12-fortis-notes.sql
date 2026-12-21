-- Unmatched payments: notes on Fortis sales that aren't patient payments
-- (a company-card test, say), so the scan lists them as explained.
--
-- Run once on each database BEFORE deploying. Additive only: one new table.

BEGIN;

CREATE TABLE "FortisTxnNote" (
    "id" TEXT NOT NULL,
    "fortisTransactionId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FortisTxnNote_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FortisTxnNote_fortisTransactionId_key" ON "FortisTxnNote"("fortisTransactionId");

COMMIT;
