-- Subscription.billingAnchorOn (Dec 2026): the billing day later due dates
-- count from once a late payment or a reschedule moved it. Null means the
-- start date, as before.
--
-- Run once on each database BEFORE deploying the code that reads it (Prisma
-- selects every column, so without it subscription queries fail). Additive
-- only: one nullable column, no data changed.

ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "billingAnchorOn" TIMESTAMP(3);
