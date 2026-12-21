-- Two-way CRM: appointments booked, moved or cancelled in the clinic CRM come
-- into RevOS. Run once on each database BEFORE deploying. Additive only: three
-- columns on ClinicIntegration (the switch defaults off) and one new table.

BEGIN;

-- AlterTable
ALTER TABLE "ClinicIntegration" ADD COLUMN     "appointmentsError" TEXT,
ADD COLUMN     "appointmentsSync" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lastAppointmentsAt" TIMESTAMP(3),
ADD COLUMN     "appointmentsSyncingUntil" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CrmAppointment" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "leadId" TEXT,
    "personExternalId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "startLocal" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "serviceName" TEXT,
    "isConsult" BOOLEAN NOT NULL DEFAULT true,
    "fromRevos" BOOLEAN NOT NULL DEFAULT false,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedKey" TEXT,
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "CrmAppointment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CrmAppointment_clinicId_startsAt_idx" ON "CrmAppointment"("clinicId", "startsAt");

-- CreateIndex
CREATE INDEX "CrmAppointment_leadId_idx" ON "CrmAppointment"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "CrmAppointment_clinicId_provider_externalId_key" ON "CrmAppointment"("clinicId", "provider", "externalId");

-- AddForeignKey
ALTER TABLE "CrmAppointment" ADD CONSTRAINT "CrmAppointment_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
