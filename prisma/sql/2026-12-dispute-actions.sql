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

ALTER TABLE "Dispute" ADD COLUMN IF NOT EXISTS "firstImport" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Dispute" ADD COLUMN IF NOT EXISTS "billingAction" TEXT;
ALTER TABLE "Dispute" ADD COLUMN IF NOT EXISTS "billingActionAt" TIMESTAMP(3);

-- Cases the first import already kept (before this column existed) are
-- history: their dispute.received audit row says so, or they were first seen
-- no later than the first import's summary post (the dispute.alert row with
-- targetId 'ALL').
UPDATE "Dispute" d SET "firstImport" = true
WHERE d."firstImport" = false
  AND (
    EXISTS (
      SELECT 1 FROM "AuditLog" a
      WHERE a."action" = 'dispute.received' AND a."targetType" = 'Dispute' AND a."targetId" = d."id"
        AND a."metadata" LIKE '%"firstImport":true%'
    )
    OR d."firstSeenAt" <= (
      SELECT MIN(a."createdAt") FROM "AuditLog" a
      WHERE a."action" = 'dispute.alert' AND a."targetType" = 'Dispute' AND a."targetId" = 'ALL'
    )
  );

COMMIT;
