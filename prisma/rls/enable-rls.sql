-- ============================================================================
-- Postgres Row-Level Security for RevOS — DEFENSE IN DEPTH behind app-code
-- tenant scoping. NOT auto-applied. Read the whole file, then validate on a
-- STAGING database before enabling in production.
--
-- WHY IT'S GATED: the app connects as one Postgres role, so RLS needs a
-- per-request clinic context set via a session GUC (app.current_clinic). If a
-- query runs WITHOUT that GUC set, these policies return ZERO rows — which will
-- break every page until the Prisma clinic-context extension
-- (src/lib/prisma-rls.ts) is wired in and proven. Enable in this order:
--   1. Wire src/lib/prisma-rls.ts into the Prisma client on staging.
--   2. Run this file on staging; exercise every role end-to-end.
--   3. Only then apply to production.
--
-- Super-admin / cron paths must set app.is_superuser = 'on' to bypass, since
-- they legitimately cross clinics.
-- ============================================================================

-- Helper: current clinic from the session GUC (NULL if unset).
CREATE OR REPLACE FUNCTION app_current_clinic() RETURNS text AS $$
  SELECT NULLIF(current_setting('app.current_clinic', true), '');
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION app_is_superuser() RETURNS boolean AS $$
  SELECT current_setting('app.is_superuser', true) = 'on';
$$ LANGUAGE sql STABLE;

-- Apply to every clinic-scoped table. Each policy: allow when super-user, or
-- when the row's clinicId matches the session clinic.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Customer','Charge','Subscription','PaymentSchedule','CheckoutSession',
    'CareCredit','AdvancedCost','ClinicPayout','InBodyTest','ChartWeek',
    'CustomerNote','KPIFlag','CustomerProviderAssignment','AuditLog'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON %I
      USING (app_is_superuser() OR "clinicId" = app_current_clinic())
      WITH CHECK (app_is_superuser() OR "clinicId" = app_current_clinic());
    $f$, t);
  END LOOP;
END $$;

-- To roll back:
--   DROP POLICY tenant_isolation ON "Customer";  (repeat per table)
--   ALTER TABLE "Customer" DISABLE ROW LEVEL SECURITY;  (repeat per table)

-- Daily flash reports (src/lib/flash/). FlashReport and FlashAccess carry
-- clinicId; FlashConsult rows follow their report. The /flash routes (an
-- implementor's clinic list) and /admin/flash-reports cross clinics by design;
-- run them under withSuperuserContext before enabling RLS on these.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['FlashAccess','FlashReport'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON %I
      USING (app_is_superuser() OR "clinicId" = app_current_clinic())
      WITH CHECK (app_is_superuser() OR "clinicId" = app_current_clinic());
    $f$, t);
  END LOOP;
  ALTER TABLE "FlashConsult" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "FlashConsult" FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON "FlashConsult"
    USING (app_is_superuser() OR EXISTS (
      SELECT 1 FROM "FlashReport" r
      WHERE r.id = "FlashConsult"."reportId" AND r."clinicId" = app_current_clinic()))
    WITH CHECK (app_is_superuser() OR EXISTS (
      SELECT 1 FROM "FlashReport" r
      WHERE r.id = "FlashConsult"."reportId" AND r."clinicId" = app_current_clinic()));
END $$;

-- Call center tables (same policy). The Telnyx webhook
-- (src/lib/call-center/dialer.ts) and the call-center routes cross clinics by
-- design; run them under withSuperuserContext before enabling RLS on these.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Lead','LeadActivity','LeadCall','DialerSession','CallRules','CallDay',
    'ClinicPhoneNumber','CallCenterAccess','LeadImport','ClinicIntegration',
    'ClinicConnectLink','CallGoal','ClinicSheetSync'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON %I
      USING (app_is_superuser() OR "clinicId" = app_current_clinic())
      WITH CHECK (app_is_superuser() OR "clinicId" = app_current_clinic());
    $f$, t);
  END LOOP;
END $$;

-- Texting (src/lib/texting/). SmsMessage rows with no clinic (offers, texts
-- from unknown numbers) are visible to the super-user context only. SmsConsent
-- is per phone number, not per clinic, so only the super-user context (the
-- queue, the Telnyx webhook, the public opt-in route) reads or writes it.
DO $$
BEGIN
  ALTER TABLE "SmsMessage" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "SmsMessage" FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON "SmsMessage"
    USING (app_is_superuser() OR "clinicId" = app_current_clinic())
    WITH CHECK (app_is_superuser() OR "clinicId" = app_current_clinic());

  ALTER TABLE "SmsConsent" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "SmsConsent" FORCE ROW LEVEL SECURITY;
  CREATE POLICY superuser_only ON "SmsConsent"
    USING (app_is_superuser())
    WITH CHECK (app_is_superuser());
END $$;

-- Multi-clinic logins (src/lib/clinic-membership.ts). ClinicMembership carries
-- clinicId, but it is read ACROSS clinics by design: the NextAuth JWT callback
-- checks a person's membership on every request before any clinic context
-- exists, the clinic switcher lists all of a person's clinics, and Admin →
-- Users edits them. Run those under withSuperuserContext before enabling RLS on
-- this table.
DO $$
BEGIN
  ALTER TABLE "ClinicMembership" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "ClinicMembership" FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON "ClinicMembership"
    USING (app_is_superuser() OR "clinicId" = app_current_clinic())
    WITH CHECK (app_is_superuser() OR "clinicId" = app_current_clinic());
END $$;
