-- Payouts sheet: columns Lisa adds, their values, and rows she adds
-- (adjustments paid by the next run). Run once on each database BEFORE
-- deploying. Additive only: three new tables.

BEGIN;

-- CreateTable
CREATE TABLE "PayoutSheetColumn" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "options" JSONB,
    "effect" TEXT NOT NULL DEFAULT 'none',
    "inReports" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PayoutSheetColumn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutSheetCell" (
    "id" TEXT NOT NULL,
    "columnId" TEXT NOT NULL,
    "rowKey" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "occurredOn" TIMESTAMP(3) NOT NULL,
    "customerId" TEXT,
    "value" TEXT NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PayoutSheetCell_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutAdjustment" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "occurredOn" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "createdById" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PayoutAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PayoutSheetCell_clinicId_occurredOn_idx" ON "PayoutSheetCell"("clinicId", "occurredOn");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutSheetCell_columnId_rowKey_key" ON "PayoutSheetCell"("columnId", "rowKey");

-- CreateIndex
CREATE INDEX "PayoutAdjustment_clinicId_occurredOn_idx" ON "PayoutAdjustment"("clinicId", "occurredOn");

-- AddForeignKey
ALTER TABLE "PayoutSheetCell" ADD CONSTRAINT "PayoutSheetCell_columnId_fkey" FOREIGN KEY ("columnId") REFERENCES "PayoutSheetColumn"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutAdjustment" ADD CONSTRAINT "PayoutAdjustment_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
