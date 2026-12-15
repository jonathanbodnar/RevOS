-- RevOS 2.0: money (Dec 2026). Payout runs, invoices to clinics, outside
-- payments (cash, Cherry, PatientNow, other), the RevOS Automations tier,
-- implementor payroll, revenue workbook imports and read-only clinic API keys.
--
-- Run once on each database BEFORE deploying the code that uses it (Prisma
-- reads every column, so without it Care Credit and payout queries fail).
-- Additive only: nullable columns on existing tables (Clinic.payoutsPaidThrough,
-- CareCredit.importBatchId/importKey, ClinicPayout.importBatchId), new tables,
-- their indexes and foreign keys. No data changes.
-- One transaction: if any statement fails, nothing is applied.
--
-- Made with `prisma migrate diff` from main's schema to this branch's; after
-- applying it, `prisma migrate diff --from-url <db> --to-schema-datamodel
-- prisma/schema.prisma` shows no difference.

BEGIN;

-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "payoutsPaidThrough" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "CareCredit" ADD COLUMN     "importBatchId" TEXT,
ADD COLUMN     "importKey" TEXT;

-- AlterTable
ALTER TABLE "ClinicPayout" ADD COLUMN     "importBatchId" TEXT;

-- CreateTable
CREATE TABLE "OutsidePayment" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "implementorId" TEXT,
    "method" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "collectedOn" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "importBatchId" TEXT,
    "importKey" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutsidePayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutRun" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "totalCents" INTEGER NOT NULL DEFAULT 0,
    "ruleJson" TEXT NOT NULL,
    "payoutId" TEXT,
    "invoiceId" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "settledAt" TIMESTAMP(3),
    "settledById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PayoutRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutLine" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "lineKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "chargeId" TEXT,
    "outsidePaymentId" TEXT,
    "careCreditId" TEXT,
    "automationsPeriodId" TEXT,
    "customerId" TEXT,
    "implementorId" TEXT,
    "occurredOn" TIMESTAMP(3) NOT NULL,
    "method" TEXT NOT NULL,
    "grossCents" INTEGER NOT NULL,
    "baseCents" INTEGER NOT NULL,
    "clinicShareCents" INTEGER NOT NULL,
    "revosShareCents" INTEGER NOT NULL,
    "implementorFeeCents" INTEGER NOT NULL DEFAULT 0,
    "collectedByClinicCents" INTEGER NOT NULL DEFAULT 0,
    "deductionCents" INTEGER NOT NULL DEFAULT 0,
    "netCents" INTEGER NOT NULL,
    "refundedCentsSnapshot" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PayoutLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicInvoice" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "issuedOn" TIMESTAMP(3) NOT NULL,
    "dueOn" TIMESTAMP(3),
    "amountCents" INTEGER NOT NULL,
    "paidCents" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'open',
    "kind" TEXT,
    "note" TEXT,
    "importBatchId" TEXT,
    "importKey" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicInvoicePayment" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "paidOn" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClinicInvoicePayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayrollRun" (
    "id" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "payDate" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "totalCents" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdById" TEXT,
    "paidAt" TIMESTAMP(3),
    "paidById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PayrollRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayrollLine" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "implementorId" TEXT,
    "implementorName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "lineKey" TEXT,
    "chargeId" TEXT,
    "outsidePaymentId" TEXT,
    "careCreditId" TEXT,
    "customerId" TEXT,
    "clinicId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "occurredOn" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PayrollLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentImport" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fileName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'applied',
    "summaryJson" TEXT NOT NULL,
    "reportJson" TEXT NOT NULL,
    "changesJson" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneById" TEXT,

    CONSTRAINT "PaymentImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicApiKey" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,

    CONSTRAINT "ClinicApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClinicAutomationsPeriod" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "startOn" TIMESTAMP(3) NOT NULL,
    "endOn" TIMESTAMP(3),
    "monthlyCents" INTEGER NOT NULL DEFAULT 30000,
    "createdById" TEXT,
    "endedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicAutomationsPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OutsidePayment_importKey_key" ON "OutsidePayment"("importKey");

-- CreateIndex
CREATE INDEX "OutsidePayment_clinicId_collectedOn_idx" ON "OutsidePayment"("clinicId", "collectedOn");

-- CreateIndex
CREATE INDEX "OutsidePayment_customerId_idx" ON "OutsidePayment"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutRun_payoutId_key" ON "PayoutRun"("payoutId");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutRun_invoiceId_key" ON "PayoutRun"("invoiceId");

-- CreateIndex
CREATE INDEX "PayoutRun_clinicId_periodStart_idx" ON "PayoutRun"("clinicId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutLine_lineKey_key" ON "PayoutLine"("lineKey");

-- CreateIndex
CREATE INDEX "PayoutLine_runId_idx" ON "PayoutLine"("runId");

-- CreateIndex
CREATE INDEX "PayoutLine_chargeId_idx" ON "PayoutLine"("chargeId");

-- CreateIndex
CREATE INDEX "PayoutLine_outsidePaymentId_idx" ON "PayoutLine"("outsidePaymentId");

-- CreateIndex
CREATE INDEX "PayoutLine_careCreditId_idx" ON "PayoutLine"("careCreditId");

-- CreateIndex
CREATE INDEX "PayoutLine_customerId_idx" ON "PayoutLine"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicInvoice_importKey_key" ON "ClinicInvoice"("importKey");

-- CreateIndex
CREATE INDEX "ClinicInvoice_clinicId_status_idx" ON "ClinicInvoice"("clinicId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicInvoice_clinicId_number_key" ON "ClinicInvoice"("clinicId", "number");

-- CreateIndex
CREATE INDEX "ClinicInvoicePayment_invoiceId_idx" ON "ClinicInvoicePayment"("invoiceId");

-- CreateIndex
CREATE INDEX "PayrollRun_periodStart_idx" ON "PayrollRun"("periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "PayrollLine_lineKey_key" ON "PayrollLine"("lineKey");

-- CreateIndex
CREATE INDEX "PayrollLine_runId_idx" ON "PayrollLine"("runId");

-- CreateIndex
CREATE INDEX "PayrollLine_implementorId_idx" ON "PayrollLine"("implementorId");

-- CreateIndex
CREATE INDEX "PayrollLine_customerId_idx" ON "PayrollLine"("customerId");

-- CreateIndex
CREATE INDEX "PaymentImport_clinicId_createdAt_idx" ON "PaymentImport"("clinicId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicApiKey_keyHash_key" ON "ClinicApiKey"("keyHash");

-- CreateIndex
CREATE INDEX "ClinicApiKey_clinicId_idx" ON "ClinicApiKey"("clinicId");

-- CreateIndex
CREATE INDEX "ClinicAutomationsPeriod_clinicId_idx" ON "ClinicAutomationsPeriod"("clinicId");

-- CreateIndex
CREATE UNIQUE INDEX "CareCredit_importKey_key" ON "CareCredit"("importKey");

-- AddForeignKey
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_implementorId_fkey" FOREIGN KEY ("implementorId") REFERENCES "Implementor"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutRun" ADD CONSTRAINT "PayoutRun_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutRun" ADD CONSTRAINT "PayoutRun_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ClinicPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutRun" ADD CONSTRAINT "PayoutRun_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "ClinicInvoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutLine" ADD CONSTRAINT "PayoutLine_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PayoutRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicInvoice" ADD CONSTRAINT "ClinicInvoice_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicInvoicePayment" ADD CONSTRAINT "ClinicInvoicePayment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "ClinicInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayrollLine" ADD CONSTRAINT "PayrollLine_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PayrollRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayrollLine" ADD CONSTRAINT "PayrollLine_implementorId_fkey" FOREIGN KEY ("implementorId") REFERENCES "Implementor"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentImport" ADD CONSTRAINT "PaymentImport_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicApiKey" ADD CONSTRAINT "ClinicApiKey_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicAutomationsPeriod" ADD CONSTRAINT "ClinicAutomationsPeriod_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
