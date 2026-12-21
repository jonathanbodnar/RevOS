-- Status texts, one wording for every clinic, and reasons on the desk.
--
-- Run once on each database BEFORE deploying. Additive only: nullable columns.
--   CallCenterSettings: the desk's texts (wording, which statuses send one,
--   the reasons offered) and the flows' wording for every clinic.
--   LeadActivity.reason: why, on Not qualified / Not interested / Cancelled /
--   Call back (null when the caller skipped it).

BEGIN;

ALTER TABLE "CallCenterSettings"
  ADD COLUMN "deskTemplatesJson" TEXT,
  ADD COLUMN "statusTextsJson" TEXT,
  ADD COLUMN "statusReasonsJson" TEXT,
  ADD COLUMN "flowTemplatesJson" TEXT;

ALTER TABLE "LeadActivity" ADD COLUMN "reason" TEXT;

COMMIT;
