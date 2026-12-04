-- RevOS December 2026 release: call center, texting, Google Sheet sync, daily
-- flash report, patient Notes tab, leaderboard, default provider, visceral fat.
--
-- Run this ONCE on the production database BEFORE the release is merged to main.
-- It only ADDS things: 2 role values, 6 columns, 20 tables, their indexes and
-- foreign keys. Nothing is dropped, renamed or changed. It runs as one
-- transaction: if any line fails, nothing is applied. (Postgres 12+ allows
-- ADD VALUE inside a transaction; the new values aren't used here.)
--
-- Generated with `prisma migrate diff` from main's schema to the release schema.

BEGIN;

ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CALL_AGENT';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'IMPLEMENTOR';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "implementorId" TEXT,
ADD COLUMN     "isCallDirector" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "telnyxCredentialId" TEXT,
ADD COLUMN     "telnyxSipUsername" TEXT;

-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "defaultProviderId" TEXT;

-- AlterTable
ALTER TABLE "InBodyTest" ADD COLUMN     "visceralFatLevel" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "CustomerNote" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT,
    "customerId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "firstName" TEXT,
    "lastName" TEXT,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "stage" TEXT NOT NULL DEFAULT 'new',
    "priority" BOOLEAN NOT NULL DEFAULT false,
    "lostReason" TEXT,
    "callbackReason" TEXT,
    "bookedVia" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dials" INTEGER NOT NULL DEFAULT 0,
    "lastCalledAt" TIMESTAMP(3),
    "lastAttemptDay" TEXT,
    "nextDueDay" TEXT,
    "callbackAt" TIMESTAMP(3),
    "apptAt" TIMESTAMP(3),
    "confirm48Day" TEXT,
    "confirm24Day" TEXT,
    "confirmDayOfDay" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "needsTextDay" TEXT,
    "skippedAt" TIMESTAMP(3),
    "lastNote" TEXT,
    "consentAt" TIMESTAMP(3),
    "consentSource" TEXT,
    "source" TEXT,
    "leadSource" TEXT,
    "externalId" TEXT,
    "sourceStatus" TEXT,
    "sheetStatus" TEXT,
    "sheetSyncedAt" TIMESTAMP(3),
    "importId" TEXT,
    "customerId" TEXT,
    "claimedById" TEXT,
    "claimedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadActivity" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "userId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "day" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "touch" TEXT,
    "scheduledAt" TIMESTAMP(3),
    "note" TEXT,
    "callId" TEXT,

    CONSTRAINT "LeadActivity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadCall" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "leadId" TEXT,
    "userId" TEXT,
    "sessionId" TEXT,
    "direction" TEXT NOT NULL DEFAULT 'outbound',
    "mode" TEXT NOT NULL DEFAULT 'manual',
    "dialNumber" INTEGER NOT NULL DEFAULT 1,
    "kind" TEXT,
    "touch" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "fromNumber" TEXT,
    "toNumber" TEXT NOT NULL,
    "telnyxCallControlId" TEXT,
    "telnyxCallLegId" TEXT,
    "telnyxCallSessionId" TEXT,
    "amdResult" TEXT,
    "hangupCause" TEXT,
    "outcome" TEXT,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "bridgedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "LeadCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DialerSession" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'connecting',
    "agentCallControlId" TEXT,
    "currentCallId" TEXT,
    "currentLeadId" TEXT,
    "lastError" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "DialerSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallRules" (
    "clinicId" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'America/Chicago',
    "dailyTarget" INTEGER NOT NULL DEFAULT 200,
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "spacingDays" INTEGER NOT NULL DEFAULT 1,
    "workDays" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5]::INTEGER[],
    "freshDays" INTEGER[] DEFAULT ARRAY[2, 3, 4, 5]::INTEGER[],
    "freshFloor" INTEGER NOT NULL DEFAULT 40,
    "callStartMinute" INTEGER NOT NULL DEFAULT 540,
    "callEndMinute" INTEGER NOT NULL DEFAULT 1140,
    "maxCallsPer24h" INTEGER NOT NULL DEFAULT 3,
    "doubleDial" BOOLEAN NOT NULL DEFAULT true,
    "rebookAttempts" INTEGER NOT NULL DEFAULT 3,
    "recycleDays" INTEGER NOT NULL DEFAULT 0,
    "confirm48h" BOOLEAN NOT NULL DEFAULT true,
    "confirm24h" BOOLEAN NOT NULL DEFAULT true,
    "confirmDayOf" BOOLEAN NOT NULL DEFAULT true,
    "ringSeconds" INTEGER NOT NULL DEFAULT 25,
    "skipVoicemail" BOOLEAN NOT NULL DEFAULT false,
    "autoDialConsentOnly" BOOLEAN NOT NULL DEFAULT true,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallRules_pkey" PRIMARY KEY ("clinicId")
);

-- CreateTable
CREATE TABLE "CallDay" (
    "clinicId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "extraFresh" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CallDay_pkey" PRIMARY KEY ("clinicId","day")
);

-- CreateTable
CREATE TABLE "ClinicPhoneNumber" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "telnyxNumberId" TEXT,
    "label" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClinicPhoneNumber_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallCenterAccess" (
    "userId" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallCenterAccess_pkey" PRIMARY KEY ("userId","clinicId")
);

-- CreateTable
CREATE TABLE "CallCenterSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "telnyxOutboundVoiceProfileId" TEXT,
    "telnyxCallControlAppId" TEXT,
    "telnyxCredentialConnectionId" TEXT,
    "webhookUrl" TEXT,
    "repDailyDials" INTEGER,
    "repDailyBooked" INTEGER,
    "smsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "marketingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "smsFromNumber" TEXT,
    "telnyxMessagingProfileId" TEXT,
    "smsHelpText" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallCenterSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallGoal" (
    "clinicId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "booked" INTEGER,
    "showed" INTEGER,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallGoal_pkey" PRIMARY KEY ("clinicId","month")
);

-- CreateTable
CREATE TABLE "FlashAccess" (
    "userId" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlashAccess_pkey" PRIMARY KEY ("userId","clinicId")
);

-- CreateTable
CREATE TABLE "FlashReport" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "implementorId" TEXT,
    "notes" TEXT,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlashReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlashConsult" (
    "id" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "leadId" TEXT,
    "customerId" TEXT,
    "firstName" TEXT NOT NULL,
    "lastInitial" TEXT NOT NULL,
    "time" TEXT,
    "status" TEXT,
    "downPaymentCents" INTEGER,
    "downPaymentDay" TEXT,
    "method" TEXT,
    "methodOther" TEXT,
    "rpaFiled" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL,
    "leadSyncedStatus" TEXT,

    CONSTRAINT "FlashConsult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadImport" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "fileName" TEXT,
    "via" TEXT NOT NULL DEFAULT 'staff',
    "createdById" TEXT,
    "linkId" TEXT,
    "rowsTotal" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "invalid" INTEGER NOT NULL DEFAULT 0,
    "patients" INTEGER NOT NULL DEFAULT 0,
    "mapping" JSONB,
    "status" TEXT NOT NULL DEFAULT 'running',
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "LeadImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicIntegration" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "credentials" TEXT,
    "accountLabel" TEXT,
    "externalId" TEXT,
    "connectedVia" TEXT,
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicIntegration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicConnectLink" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "createdById" TEXT,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClinicConnectLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicSheetSync" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenHint" TEXT NOT NULL,
    "style" TEXT NOT NULL DEFAULT 'detailed',
    "sheetName" TEXT,
    "sheetUrl" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "lastPushAt" TIMESTAMP(3),
    "lastPullAt" TIMESTAMP(3),
    "lastError" TEXT,
    "rowsLinked" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ClinicSheetSync_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsMessage" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT,
    "leadId" TEXT,
    "phone" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "refAt" TIMESTAMP(3),
    "fromNumber" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "skipReason" TEXT,
    "sendAfter" TIMESTAMP(3),
    "telnyxMessageId" TEXT,
    "error" TEXT,
    "sentById" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SmsMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsConsent" (
    "phone" TEXT NOT NULL,
    "appointments" BOOLEAN NOT NULL DEFAULT false,
    "marketing" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "optedOutAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SmsConsent_pkey" PRIMARY KEY ("phone")
);

-- CreateIndex
CREATE INDEX "CustomerNote_clinicId_idx" ON "CustomerNote"("clinicId");

-- CreateIndex
CREATE INDEX "CustomerNote_customerId_createdAt_idx" ON "CustomerNote"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "Lead_clinicId_stage_idx" ON "Lead"("clinicId", "stage");

-- CreateIndex
CREATE INDEX "Lead_clinicId_nextDueDay_idx" ON "Lead"("clinicId", "nextDueDay");

-- CreateIndex
CREATE INDEX "Lead_customerId_idx" ON "Lead"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_clinicId_phone_key" ON "Lead"("clinicId", "phone");

-- CreateIndex
CREATE INDEX "LeadActivity_leadId_at_idx" ON "LeadActivity"("leadId", "at");

-- CreateIndex
CREATE INDEX "LeadActivity_clinicId_day_idx" ON "LeadActivity"("clinicId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "LeadCall_telnyxCallControlId_key" ON "LeadCall"("telnyxCallControlId");

-- CreateIndex
CREATE INDEX "LeadCall_clinicId_startedAt_idx" ON "LeadCall"("clinicId", "startedAt");

-- CreateIndex
CREATE INDEX "LeadCall_leadId_startedAt_idx" ON "LeadCall"("leadId", "startedAt");

-- CreateIndex
CREATE INDEX "LeadCall_sessionId_idx" ON "LeadCall"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "DialerSession_agentCallControlId_key" ON "DialerSession"("agentCallControlId");

-- CreateIndex
CREATE INDEX "DialerSession_userId_status_idx" ON "DialerSession"("userId", "status");

-- CreateIndex
CREATE INDEX "DialerSession_clinicId_status_idx" ON "DialerSession"("clinicId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicPhoneNumber_e164_key" ON "ClinicPhoneNumber"("e164");

-- CreateIndex
CREATE INDEX "ClinicPhoneNumber_clinicId_idx" ON "ClinicPhoneNumber"("clinicId");

-- CreateIndex
CREATE INDEX "CallCenterAccess_clinicId_idx" ON "CallCenterAccess"("clinicId");

-- CreateIndex
CREATE INDEX "FlashAccess_clinicId_idx" ON "FlashAccess"("clinicId");

-- CreateIndex
CREATE INDEX "FlashReport_day_idx" ON "FlashReport"("day");

-- CreateIndex
CREATE INDEX "FlashReport_implementorId_day_idx" ON "FlashReport"("implementorId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "FlashReport_clinicId_day_userId_key" ON "FlashReport"("clinicId", "day", "userId");

-- CreateIndex
CREATE INDEX "FlashConsult_reportId_position_idx" ON "FlashConsult"("reportId", "position");

-- CreateIndex
CREATE INDEX "FlashConsult_leadId_idx" ON "FlashConsult"("leadId");

-- CreateIndex
CREATE INDEX "FlashConsult_customerId_idx" ON "FlashConsult"("customerId");

-- CreateIndex
CREATE INDEX "LeadImport_clinicId_createdAt_idx" ON "LeadImport"("clinicId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicIntegration_clinicId_provider_key" ON "ClinicIntegration"("clinicId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicConnectLink_tokenHash_key" ON "ClinicConnectLink"("tokenHash");

-- CreateIndex
CREATE INDEX "ClinicConnectLink_clinicId_idx" ON "ClinicConnectLink"("clinicId");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicSheetSync_clinicId_key" ON "ClinicSheetSync"("clinicId");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicSheetSync_tokenHash_key" ON "ClinicSheetSync"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "SmsMessage_telnyxMessageId_key" ON "SmsMessage"("telnyxMessageId");

-- CreateIndex
CREATE INDEX "SmsMessage_phone_createdAt_idx" ON "SmsMessage"("phone", "createdAt");

-- CreateIndex
CREATE INDEX "SmsMessage_leadId_createdAt_idx" ON "SmsMessage"("leadId", "createdAt");

-- CreateIndex
CREATE INDEX "SmsMessage_status_sendAfter_idx" ON "SmsMessage"("status", "sendAfter");

-- CreateIndex
CREATE INDEX "SmsMessage_clinicId_createdAt_idx" ON "SmsMessage"("clinicId", "createdAt");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_implementorId_fkey" FOREIGN KEY ("implementorId") REFERENCES "Implementor"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_defaultProviderId_fkey" FOREIGN KEY ("defaultProviderId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerNote" ADD CONSTRAINT "CustomerNote_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerNote" ADD CONSTRAINT "CustomerNote_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_importId_fkey" FOREIGN KEY ("importId") REFERENCES "LeadImport"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadCall" ADD CONSTRAINT "LeadCall_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallRules" ADD CONSTRAINT "CallRules_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicPhoneNumber" ADD CONSTRAINT "ClinicPhoneNumber_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallCenterAccess" ADD CONSTRAINT "CallCenterAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallCenterAccess" ADD CONSTRAINT "CallCenterAccess_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallGoal" ADD CONSTRAINT "CallGoal_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashAccess" ADD CONSTRAINT "FlashAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashAccess" ADD CONSTRAINT "FlashAccess_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashReport" ADD CONSTRAINT "FlashReport_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashReport" ADD CONSTRAINT "FlashReport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashReport" ADD CONSTRAINT "FlashReport_implementorId_fkey" FOREIGN KEY ("implementorId") REFERENCES "Implementor"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashConsult" ADD CONSTRAINT "FlashConsult_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "FlashReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashConsult" ADD CONSTRAINT "FlashConsult_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadImport" ADD CONSTRAINT "LeadImport_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicIntegration" ADD CONSTRAINT "ClinicIntegration_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicConnectLink" ADD CONSTRAINT "ClinicConnectLink_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicSheetSync" ADD CONSTRAINT "ClinicSheetSync_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsMessage" ADD CONSTRAINT "SmsMessage_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsMessage" ADD CONSTRAINT "SmsMessage_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;

-- Check (should list 20 tables):
-- SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN
--   ('CustomerNote','Lead','LeadActivity','LeadCall','DialerSession','CallRules','CallDay','ClinicPhoneNumber',
--    'CallCenterAccess','CallCenterSettings','CallGoal','FlashAccess','FlashReport','FlashConsult','LeadImport',
--    'ClinicIntegration','ClinicConnectLink','ClinicSheetSync','SmsMessage','SmsConsent') ORDER BY 1;
