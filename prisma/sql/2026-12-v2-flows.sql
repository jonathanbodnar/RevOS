-- RevOS 2.0 flows (Dec 2026): automated patient texts and steps
-- (src/lib/flows/): welcome, receipts, notices before a renewal, failed-card
-- and card requests (Push), win-back, late-cancel / no-show fees, each
-- clinic's flow settings, and the account-texts switch.
--
-- Run once on each database BEFORE deploying the code that uses it (Prisma
-- selects every column, so without them texting, leads, consent and the
-- texting settings fail). Additive only: four nullable or defaulted columns
-- and four new tables; no data changes. One transaction: if any statement
-- fails, nothing is applied.

BEGIN;

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "winBackAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "CallCenterSettings" ADD COLUMN     "accountTextsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SmsMessage" ADD COLUMN     "customerId" TEXT;

-- AlterTable
ALTER TABLE "SmsConsent" ADD COLUMN     "billing" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ClinicFlowSettings" (
    "clinicId" TEXT NOT NULL,
    "pausedFlows" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "templatesJson" TEXT,
    "preChargeDays" INTEGER,
    "cardRequestDays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "cardRequestLookbackDays" INTEGER,
    "lateCancelHours" INTEGER,
    "noShowFeeCents" INTEGER,
    "winBackDays" INTEGER,
    "winBackSecondDays" INTEGER,
    "reminderDaysBefore" INTEGER,
    "reminderMinute" INTEGER,
    "dayOfMinute" INTEGER,
    "callScript" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicFlowSettings_pkey" PRIMARY KEY ("clinicId")
);

-- CreateTable
CREATE TABLE "FlowEvent" (
    "id" TEXT NOT NULL,
    "flow" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "clinicId" TEXT,
    "customerId" TEXT,
    "leadId" TEXT,
    "smsId" TEXT,
    "status" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlowEnrollment" (
    "id" TEXT NOT NULL,
    "flow" TEXT NOT NULL,
    "clinicId" TEXT,
    "customerId" TEXT NOT NULL,
    "leadId" TEXT,
    "refKey" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "step" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "stopReason" TEXT,
    "lastTouchAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlowEnrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NoShowFee" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "customerId" TEXT,
    "apptAt" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "markedById" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "paymentMethodId" TEXT,
    "chargeId" TEXT,
    "fortisTransactionId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NoShowFee_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FlowEvent_key_key" ON "FlowEvent"("key");

-- CreateIndex
CREATE INDEX "FlowEvent_flow_createdAt_idx" ON "FlowEvent"("flow", "createdAt");

-- CreateIndex
CREATE INDEX "FlowEvent_customerId_createdAt_idx" ON "FlowEvent"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "FlowEnrollment_flow_status_nextAt_idx" ON "FlowEnrollment"("flow", "status", "nextAt");

-- CreateIndex
CREATE INDEX "FlowEnrollment_clinicId_flow_idx" ON "FlowEnrollment"("clinicId", "flow");

-- CreateIndex
CREATE UNIQUE INDEX "FlowEnrollment_flow_customerId_refKey_key" ON "FlowEnrollment"("flow", "customerId", "refKey");

-- CreateIndex
CREATE INDEX "NoShowFee_status_createdAt_idx" ON "NoShowFee"("status", "createdAt");

-- CreateIndex
CREATE INDEX "NoShowFee_clinicId_status_idx" ON "NoShowFee"("clinicId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "NoShowFee_leadId_apptAt_key" ON "NoShowFee"("leadId", "apptAt");

-- CreateIndex
CREATE INDEX "SmsMessage_customerId_createdAt_idx" ON "SmsMessage"("customerId", "createdAt");

-- AddForeignKey
ALTER TABLE "SmsMessage" ADD CONSTRAINT "SmsMessage_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicFlowSettings" ADD CONSTRAINT "ClinicFlowSettings_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
