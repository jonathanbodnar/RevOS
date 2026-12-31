-- Disputes, part 2: holding billing on a disputed card (docs/disputes.md).
-- Run once on each database BEFORE deploying (Prisma selects every column).
-- Additive only: nullable columns, no defaults to backfill. Safe to re-run.

BEGIN;

ALTER TABLE "PaymentMethod" ADD COLUMN IF NOT EXISTS "blockedAt" TIMESTAMP(3);
ALTER TABLE "PaymentMethod" ADD COLUMN IF NOT EXISTS "blockedReason" TEXT;
ALTER TABLE "PaymentMethod" ADD COLUMN IF NOT EXISTS "blockedDisputeId" TEXT;

ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "heldAt" TIMESTAMP(3);
ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "heldReason" TEXT;
ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "heldDisputeId" TEXT;

ALTER TABLE "PaymentSchedule" ADD COLUMN IF NOT EXISTS "heldAt" TIMESTAMP(3);
ALTER TABLE "PaymentSchedule" ADD COLUMN IF NOT EXISTS "heldReason" TEXT;
ALTER TABLE "PaymentSchedule" ADD COLUMN IF NOT EXISTS "heldDisputeId" TEXT;

ALTER TABLE "Dispute" ADD COLUMN IF NOT EXISTS "billingAction" TEXT;
ALTER TABLE "Dispute" ADD COLUMN IF NOT EXISTS "billingActionAt" TIMESTAMP(3);

COMMIT;
