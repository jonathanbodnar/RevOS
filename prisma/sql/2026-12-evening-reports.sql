-- The evening Slack reports' channels. Run once on each database BEFORE
-- deploying. Additive only: two nullable columns.

BEGIN;

ALTER TABLE "CallCenterSettings"
  ADD COLUMN "slackImplementorChannel" TEXT,
  ADD COLUMN "slackCallCenterChannel" TEXT;

COMMIT;
