-- RevOS "Front desk" clinic role (December 2026, Lisa's request): one person
-- on a clinic's team who adds a patient's card and runs it (a one-time charge,
-- or a hold to test it), without clinic admin powers. See src/lib/roles.ts.
--
-- Run this ONCE on each database (Dev, then production) BEFORE the branch is
-- deployed there. It only ADDS things: 1 value on the "Role" enum, and
-- FRONT_DESK in the CHECK constraint on "ClinicMembership"."role" (so a front
-- desk person can also work at another clinic). No table, column or row is
-- dropped, renamed or changed. Safe to run twice.
--
-- Why two transactions: Postgres (12+) lets ALTER TYPE ... ADD VALUE run inside
-- a transaction, but the new value can't be USED until that transaction has
-- committed. The CHECK constraint below names 'FRONT_DESK', so in the same
-- transaction it fails with: unsafe use of new value "FRONT_DESK" of enum type
-- "Role" (HINT: New enum values must be committed before they can be used).
-- So step 1 commits on its own, then step 2 runs as one transaction.
--
-- This works however the file is run:
--   - `npx prisma db execute --url <db> --file prisma/sql/2026-12-front-desk-role.sql`;
--   - pasted into an SQL editor that sends the whole file at once (Supabase):
--     Postgres runs the statements before the first COMMIT as one implicit
--     transaction, and that COMMIT commits it, so step 2 sees the new value;
--   - psql -f (each statement on its own): the COMMIT after step 1 only warns
--     "there is no transaction in progress";
--   - psql --single-transaction: the COMMIT ends psql's transaction early,
--     which is what step 1 needs.
-- If step 2 fails, nothing in it is applied; step 1 (an unused enum value) is
-- harmless on its own, and running the file again finishes the job. Before
-- re-running in the same session, run ROLLBACK (or open a new connection):
-- after an error the session sits in the failed transaction and refuses
-- every statement until it ends.
--
-- Step 2 changes the constraint on "ClinicMembership", which needs an
-- exclusive lock on the table. It gives up after 5 seconds rather than queue
-- behind a long-running query (and hold up every request behind it); if it
-- times out, ROLLBACK and run the file again.
--
-- Checked on a local embedded Postgres 17 (December 16, 2026), each way above
-- (psql's two by sending the statements the way it does): main's schema, with
-- the multi-clinic CHECK constraint, plus this file gives an empty
-- `prisma migrate diff` to this branch's schema.prisma; a FRONT_DESK
-- membership saves and a BILLING_DEPT one is still refused; running the file
-- twice changes nothing; both steps in one transaction fail with the error
-- above and apply nothing; and with the table held by another session, step 2
-- gives up after 5 seconds, then ROLLBACK and a second run finish the job. Prisma doesn't model CHECK constraints, so
-- the diff covers the enum; the queries at the end check the constraint.

-- Step 1: the new role.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'FRONT_DESK';
COMMIT;

-- Step 2: memberships may be front desk too (they were clinic admin or provider only).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "ClinicMembership" DROP CONSTRAINT IF EXISTS "ClinicMembership_role_check";
ALTER TABLE "ClinicMembership" ADD CONSTRAINT "ClinicMembership_role_check" CHECK ("role" IN ('CLINIC_ADMIN', 'PROVIDER', 'FRONT_DESK'));
COMMIT;

-- Check (should list FRONT_DESK, and a constraint naming it):
-- SELECT unnest(enum_range(NULL::"Role"));
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ClinicMembership_role_check';
