-- RevOS multi-clinic login (December 2026): one login across clinics, with a
-- role per clinic, for clinic admins and providers who work at several clinics.
--
-- Run this ONCE on each database (Dev, then production) BEFORE the branch is
-- deployed there, and after prisma/sql/2026-12-release.sql. It only ADDS
-- things: 1 column on "User" (lastClinicId), 1 table ("ClinicMembership"), its
-- index, 2 foreign keys and a CHECK constraint. Nothing is dropped, renamed or
-- changed, and no existing row is touched: every user's clinicId and role stay
-- their home clinic and role. It runs as one transaction: if any line fails,
-- nothing is applied.
--
-- Generated with `prisma migrate diff` from release/dec-2026's schema to this
-- branch's schema. The CHECK constraint at the end is added by hand (Prisma
-- can't express it): memberships are for CLINIC_ADMIN and PROVIDER only.

BEGIN;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "lastClinicId" TEXT;

-- CreateTable
CREATE TABLE "ClinicMembership" (
    "userId" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "ClinicMembership_pkey" PRIMARY KEY ("userId","clinicId")
);

-- CreateIndex
CREATE INDEX "ClinicMembership_clinicId_idx" ON "ClinicMembership"("clinicId");

-- AddForeignKey
ALTER TABLE "ClinicMembership" ADD CONSTRAINT "ClinicMembership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClinicMembership" ADD CONSTRAINT "ClinicMembership_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Only clinic admins and providers work at more than one clinic this way.
ALTER TABLE "ClinicMembership" ADD CONSTRAINT "ClinicMembership_role_check" CHECK ("role" IN ('CLINIC_ADMIN', 'PROVIDER'));

COMMIT;

-- Check (should list 1 table and 1 column):
-- SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ClinicMembership';
-- SELECT column_name FROM information_schema.columns WHERE table_name = 'User' AND column_name = 'lastClinicId';
