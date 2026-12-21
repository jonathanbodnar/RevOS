-- Implementor portal: each implementor's usual clinic and work days, and
-- their public flash link. Run once on each database BEFORE deploying.
-- Additive only: nullable columns (workDays defaults to Mon-Fri), one unique
-- index, one foreign key.

BEGIN;

ALTER TABLE "Implementor" ADD COLUMN     "defaultClinicId" TEXT,
ADD COLUMN     "flashLinkAt" TIMESTAMP(3),
ADD COLUMN     "flashLinkEnc" TEXT,
ADD COLUMN     "flashLinkHash" TEXT,
ADD COLUMN     "flashLinkUsedAt" TIMESTAMP(3),
ADD COLUMN     "workDays" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5]::INTEGER[];

CREATE UNIQUE INDEX "Implementor_flashLinkHash_key" ON "Implementor"("flashLinkHash");

ALTER TABLE "Implementor" ADD CONSTRAINT "Implementor_defaultClinicId_fkey" FOREIGN KEY ("defaultClinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
