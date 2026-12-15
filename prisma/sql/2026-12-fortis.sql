-- Moving Premier's billing from LunarPay to Fortis (Dec 2026).
--
-- Run once on each database BEFORE deploying the Fortis code. Additive only:
-- new columns and one new table; LunarPay id columns become optional (their
-- values are all kept). One transaction: if any statement fails, nothing is
-- applied.
--
-- The old code keeps working on this schema: processor defaults to
-- 'lunarpay', so anything the old code creates stays LunarPay's and the new
-- billing cron never touches it.

BEGIN;

-- Charge.fortisTransactionId becomes unique. Stop here, before changing
-- anything, if two rows already share one (check them by hand first).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Charge"
    WHERE "fortisTransactionId" IS NOT NULL
    GROUP BY "fortisTransactionId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Charge rows share a fortisTransactionId; resolve them before adding the unique index';
  END IF;
END $$;

ALTER TABLE "PaymentMethod" ADD COLUMN "fortisAccountVaultId" TEXT,
ALTER COLUMN "lunarpayPaymentMethodId" DROP NOT NULL;

ALTER TABLE "Charge" ALTER COLUMN "lunarpayChargeId" DROP NOT NULL;

ALTER TABLE "Subscription" ADD COLUMN "processor" TEXT NOT NULL DEFAULT 'lunarpay',
ALTER COLUMN "lunarpaySubscriptionId" DROP NOT NULL;

ALTER TABLE "PaymentSchedule" ADD COLUMN "processor" TEXT NOT NULL DEFAULT 'lunarpay',
ALTER COLUMN "lunarpayScheduleId" DROP NOT NULL;

ALTER TABLE "CheckoutSession" ALTER COLUMN "lunarpaySessionId" DROP NOT NULL;

CREATE TABLE "BillingAttempt" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "fortisTransactionId" TEXT,
    "chargeId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BillingAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BillingAttempt_status_idx" ON "BillingAttempt"("status");
CREATE UNIQUE INDEX "BillingAttempt_kind_targetId_periodKey_attempt_key" ON "BillingAttempt"("kind", "targetId", "periodKey", "attempt");
CREATE UNIQUE INDEX "PaymentMethod_fortisAccountVaultId_key" ON "PaymentMethod"("fortisAccountVaultId");
CREATE UNIQUE INDEX "Charge_fortisTransactionId_key" ON "Charge"("fortisTransactionId");

COMMIT;
