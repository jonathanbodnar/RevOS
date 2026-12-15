-- RevOS 2.0: schedule (Dec 2026). The team schedule, calendar links, consult
-- bookings sent to clinic CRMs, clinic notes read from CRMs, and the sheet
-- importers (team schedule, Consults Booked, flash history, notes exports).
--
-- Run once on each database BEFORE deploying the code that uses it (Prisma
-- selects every column, so ClinicIntegration and FlashReport queries fail
-- without the new columns). Additive only: six new tables, three nullable or
-- defaulted columns, no data changed. One transaction: if any statement
-- fails, nothing is applied. Needs 2026-12-billing-anchor.sql first (already
-- on production); independent of 2026-12-v2-churn.sql (either order).

BEGIN;

-- Existing tables: new columns only.
ALTER TABLE "FlashReport" ADD COLUMN "importId" TEXT;

ALTER TABLE "ClinicIntegration" ADD COLUMN "bookingConfig" JSONB,
ADD COLUMN "bookingsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- The team schedule.
CREATE TABLE "TeamShift" (
    "id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'on_site',
    "userId" TEXT,
    "implementorId" TEXT,
    "label" TEXT NOT NULL,
    "clinicId" TEXT,
    "hours" TEXT,
    "tentative" BOOLEAN NOT NULL DEFAULT false,
    "importId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamShift_pkey" PRIMARY KEY ("id")
);

-- Sheet imports (preview, safe re-run, undo by batch).
CREATE TABLE "SheetImport" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "clinicId" TEXT,
    "fileName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'done',
    "rowsTotal" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "flagged" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneById" TEXT,

    CONSTRAINT "SheetImport_pkey" PRIMARY KEY ("id")
);

-- Consult bookings and their CRM status.
CREATE TABLE "ConsultBooking" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "apptAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'desk',
    "bookedById" TEXT,
    "bookedByName" TEXT,
    "bookedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "crmProvider" TEXT,
    "crmStatus" TEXT NOT NULL DEFAULT 'pending',
    "crmExternalId" TEXT,
    "crmError" TEXT,
    "crmAttempts" INTEGER NOT NULL DEFAULT 0,
    "crmSentAt" TIMESTAMP(3),
    "enteredAt" TIMESTAMP(3),
    "enteredById" TEXT,
    "changedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelNeedsCrm" BOOLEAN NOT NULL DEFAULT true,
    "importId" TEXT,
    "importKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConsultBooking_pkey" PRIMARY KEY ("id")
);

-- Clinic notes from CRMs and exports (body encrypted by the app).
CREATE TABLE "CrmNote" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "notedAt" TIMESTAMP(3) NOT NULL,
    "author" TEXT,
    "body" TEXT NOT NULL,
    "importId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmNote_pkey" PRIMARY KEY ("id")
);

-- Calendar links (ICS), one per person (and clinic): token hash for lookup,
-- encrypted token to show again, liveKey unique while the link works.
CREATE TABLE "CalendarFeed" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "userId" TEXT,
    "clinicId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "liveKey" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "lastFetchedAt" TIMESTAMP(3),

    CONSTRAINT "CalendarFeed_pkey" PRIMARY KEY ("id")
);

-- Settings for the checks and calendar links (one row, id "default"; none = defaults).
CREATE TABLE "ScheduleSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "crmBookingGraceHours" INTEGER NOT NULL DEFAULT 24,
    "saleNoPlanGraceDays" INTEGER NOT NULL DEFAULT 3,
    "outsidePaymentGraceDays" INTEGER NOT NULL DEFAULT 7,
    "checkLookbackDays" INTEGER NOT NULL DEFAULT 60,
    "feedDaysBack" INTEGER NOT NULL DEFAULT 30,
    "feedDaysAhead" INTEGER NOT NULL DEFAULT 120,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduleSettings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TeamShift_day_idx" ON "TeamShift"("day");
CREATE INDEX "TeamShift_userId_day_idx" ON "TeamShift"("userId", "day");
CREATE INDEX "TeamShift_clinicId_day_idx" ON "TeamShift"("clinicId", "day");
CREATE INDEX "TeamShift_importId_idx" ON "TeamShift"("importId");
CREATE INDEX "SheetImport_kind_createdAt_idx" ON "SheetImport"("kind", "createdAt");
CREATE INDEX "SheetImport_clinicId_createdAt_idx" ON "SheetImport"("clinicId", "createdAt");
CREATE INDEX "ConsultBooking_clinicId_crmStatus_idx" ON "ConsultBooking"("clinicId", "crmStatus");
CREATE INDEX "ConsultBooking_clinicId_apptAt_idx" ON "ConsultBooking"("clinicId", "apptAt");
CREATE INDEX "ConsultBooking_leadId_idx" ON "ConsultBooking"("leadId");
CREATE INDEX "ConsultBooking_importId_idx" ON "ConsultBooking"("importId");
CREATE UNIQUE INDEX "ConsultBooking_importKey_key" ON "ConsultBooking"("importKey");
CREATE INDEX "ConsultBooking_bookedById_apptAt_idx" ON "ConsultBooking"("bookedById", "apptAt");
CREATE INDEX "CrmNote_customerId_notedAt_idx" ON "CrmNote"("customerId", "notedAt");
CREATE INDEX "CrmNote_importId_idx" ON "CrmNote"("importId");
CREATE UNIQUE INDEX "CrmNote_clinicId_source_externalId_key" ON "CrmNote"("clinicId", "source", "externalId");
CREATE UNIQUE INDEX "CalendarFeed_tokenHash_key" ON "CalendarFeed"("tokenHash");
CREATE UNIQUE INDEX "CalendarFeed_liveKey_key" ON "CalendarFeed"("liveKey");
CREATE INDEX "CalendarFeed_userId_idx" ON "CalendarFeed"("userId");
CREATE INDEX "CalendarFeed_clinicId_idx" ON "CalendarFeed"("clinicId");

ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_implementorId_fkey" FOREIGN KEY ("implementorId") REFERENCES "Implementor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SheetImport" ADD CONSTRAINT "SheetImport_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConsultBooking" ADD CONSTRAINT "ConsultBooking_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrmNote" ADD CONSTRAINT "CrmNote_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrmNote" ADD CONSTRAINT "CrmNote_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CalendarFeed" ADD CONSTRAINT "CalendarFeed_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CalendarFeed" ADD CONSTRAINT "CalendarFeed_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
