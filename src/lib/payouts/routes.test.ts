import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { hashApiKey } from "../clinic-api/keys";
import { POST as createRun } from "../../app/api/admin/payouts/runs/route";
import { POST as runAction, DELETE as deleteRun } from "../../app/api/admin/payouts/runs/[id]/route";
import { POST as createInvoice } from "../../app/api/admin/payouts/invoices/route";
import { POST as invoiceAction } from "../../app/api/admin/payouts/invoices/[id]/route";
import { POST as createPayroll } from "../../app/api/admin/payroll/runs/route";
import { POST as payrollAction, DELETE as deletePayroll } from "../../app/api/admin/payroll/runs/[id]/route";
import { PUT as automations } from "../../app/api/admin/clinics/[id]/automations/route";
import { POST as importWorkbook } from "../../app/api/admin/payouts/import/route";
import { DELETE as undoImport } from "../../app/api/admin/payouts/import/[id]/route";
import { POST as addOutside } from "../../app/api/clinic/customers/[id]/outside-payments/route";
import { DELETE as removeOutside } from "../../app/api/clinic/customers/[id]/outside-payments/[opId]/route";
import { POST as createKey } from "../../app/api/clinic/api-keys/route";
import { DELETE as revokeKey } from "../../app/api/clinic/api-keys/[id]/route";
import { GET as apiEarnings } from "../../app/api/v1/clinic/earnings/route";
import { GET as apiPayments } from "../../app/api/v1/clinic/payments/route";
import { GET as apiSubscriptions } from "../../app/api/v1/clinic/subscriptions/route";
import { GET as apiPayouts } from "../../app/api/v1/clinic/payouts/route";
import { GET as apiInvoices } from "../../app/api/v1/clinic/invoices/route";
import { DELETE as deletePayout } from "../../app/api/admin/clinic-payouts/[id]/route";
import { POST as logPayout } from "../../app/api/admin/clinic-payouts/route";
import { DELETE as deleteClinic } from "../../app/api/admin/clinics/[id]/route";
import { DELETE as deletePatient } from "../../app/api/clinic/customers/[id]/route";
import { GET as earningsCsv } from "../../app/api/clinic/earnings/csv/route";
import { auditUse } from "../clinic-api/keys";

// Who may use each new money route. The real handlers and guards run; the
// session and the database are mocked (made-up ids only).

const nextAuth = createRequire(import.meta.url)("next-auth/next");
const as = (originalRole: string | null, effectiveClinicId: string | null = "clinic-1") =>
  originalRole ? { user: { id: "u-1", originalRole, effectiveClinicId } } : null;
const req = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/test", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const get = (path: string, key?: string) => new Request(`http://localhost${path}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const signedIn = (session: unknown) => mock.method(nextAuth, "getServerSession", async () => session);

const adminMoneyRoutes: [string, () => Promise<Response | undefined>][] = [
  ["create run", () => createRun(req({}))],
  ["run action", () => runAction(req({ action: "refresh" }), ctx({ id: "run-1" }))],
  ["delete run", () => deleteRun(req(), ctx({ id: "run-1" }))],
  ["create invoice", () => createInvoice(req({}))],
  ["invoice action", () => invoiceAction(req({ action: "void" }), ctx({ id: "inv-1" }))],
  ["create payroll", () => createPayroll(req({}))],
  ["payroll action", () => payrollAction(req({ action: "refresh" }), ctx({ id: "pr-1" }))],
  ["delete payroll", () => deletePayroll(req(), ctx({ id: "pr-1" }))],
];

test("payouts, invoices and payroll: signed-out is 401; clinic staff, call center and implementors are 403", async () => {
  for (const [name, call] of adminMoneyRoutes) {
    signedIn(null);
    assert.equal((await call())?.status, 401, `${name}: signed out`);
    for (const role of ["CLINIC_ADMIN", "PROVIDER", "CALL_AGENT", "IMPLEMENTOR"]) {
      mock.restoreAll();
      mock.method(prisma.auditLog, "create", async () => ({}));
      signedIn(as(role));
      assert.equal((await call())?.status, 403, `${name}: ${role}`);
    }
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
  }
});

test("the billing department can run payouts but not reopen a settled run", async () => {
  signedIn(as("BILLING_DEPT", null));
  assert.equal((await createRun(req({ clinicId: "c", first: "bad", last: "2026-12-01" })))?.status, 400, "past the guard, refused on input");
  assert.equal((await runAction(req({ action: "reopen" }), ctx({ id: "run-1" })))?.status, 403);
  assert.equal((await payrollAction(req({ action: "reopen" }), ctx({ id: "pr-1" })))?.status, 403);
});

test("Automations tier and workbook imports are super admin only", async () => {
  for (const session of [null, as("BILLING_DEPT", null), as("CLINIC_ADMIN")]) {
    signedIn(session);
    assert.ok([401, 403].includes((await automations(req({ enabled: true }), ctx({ id: "clinic-1" })))?.status ?? 0));
    assert.ok([401, 403].includes((await importWorkbook(req({})))?.status ?? 0));
    assert.ok([401, 403].includes((await undoImport(req(), ctx({ id: "imp-1" })))?.status ?? 0));
  }
});

test("outside payments: only a super admin inside the clinic", async () => {
  for (const session of [null, as("CLINIC_ADMIN"), as("PROVIDER"), as("BILLING_DEPT", null)]) {
    signedIn(session);
    assert.ok([400, 401, 403].includes((await addOutside(req({ method: "cash", amount: "10", collectedOn: "2026-12-01" }), ctx({ id: "cust-1" })))?.status ?? 0));
    assert.ok([400, 401, 403].includes((await removeOutside(req(), ctx({ id: "cust-1", opId: "op-1" })))?.status ?? 0));
  }
  signedIn(as("SUPER_ADMIN"));
  mock.method(prisma.customer, "findFirst", async (a: { where: { clinicId: string } }) => {
    assert.equal(a.where.clinicId, "clinic-1", "scoped to the clinic in context");
    return { id: "cust-1", implementorId: "imp-1" };
  });
  mock.method(prisma.implementor, "findUnique", async () => ({ id: "imp-1" }));
  const create = mock.method(prisma.outsidePayment, "create", async (a: { data: Record<string, unknown> }) => ({ id: "op-1", ...a.data }));
  const res = await addOutside(req({ method: "cherry", amount: "1500", collectedOn: "2026-12-01" }), ctx({ id: "cust-1" }));
  assert.ok(res);
  assert.equal(res.status, 201);
  const data = create.mock.calls[0].arguments[0].data;
  assert.equal(data.amountCents, 150_000);
  assert.equal(data.implementorId, "imp-1", "defaults to the patient's implementor");
  assert.equal((await addOutside(req({ method: "venmo", amount: "1", collectedOn: "2026-12-01" }), ctx({ id: "cust-1" })))?.status, 400);
});

test("API keys: providers can't make them; a clinic admin gets the key once and only its hash is stored", async () => {
  signedIn(null);
  assert.equal((await createKey(req({ name: "x" })))?.status, 401);
  signedIn(as("PROVIDER"));
  assert.equal((await createKey(req({ name: "x" })))?.status, 403);
  assert.equal((await revokeKey(req(), ctx({ id: "k-1" })))?.status, 403);

  mock.restoreAll();
  mock.method(prisma.auditLog, "create", async () => ({}));
  signedIn(as("CLINIC_ADMIN"));
  mock.method(prisma.clinicApiKey, "count", async () => 0);
  const create = mock.method(prisma.clinicApiKey, "create", async (a: { data: Record<string, unknown> }) => ({ id: "k-1", ...a.data }));
  const res = await createKey(req({ name: "Books" }));
  assert.ok(res);
  assert.equal(res.status, 201);
  const { data } = (await res.json()) as { data: { key: string; prefix: string } };
  assert.match(data.key, /^revos_live_[A-Za-z0-9_-]{30,}$/);
  const stored = create.mock.calls[0].arguments[0].data;
  assert.equal(stored.clinicId, "clinic-1");
  assert.equal(stored.keyHash, hashApiKey(data.key));
  assert.ok(!JSON.stringify(stored).includes(data.key), "the key itself is never stored");
  const revoke = mock.method(prisma.clinicApiKey, "updateMany", async () => ({ count: 1 }));
  assert.equal((await revokeKey(req(), ctx({ id: "k-1" })))?.status, 200);
  assert.equal((revoke.mock.calls[0].arguments[0] as { where: { clinicId: string } }).where.clinicId, "clinic-1", "only the clinic's own keys");
});

test("the clinic API: no key, a wrong key or a revoked key is 401", async () => {
  const key = "revos_live_abcdefghijklmnopqrstuvwxyz012345";
  mock.method(prisma.clinicApiKey, "findUnique", async (a: { where: { keyHash: string } }) =>
    a.where.keyHash === hashApiKey(key) ? { id: "k-1", clinicId: "clinic-1", revokedAt: new Date(), lastUsedAt: null } : null,
  );
  for (const route of [apiEarnings, apiPayments, apiSubscriptions, apiPayouts, apiInvoices]) {
    assert.equal((await route(get("/api/v1/clinic/x")))?.status, 401, "no key");
    assert.equal((await route(get("/api/v1/clinic/x", "revos_live_wrongwrongwrongwrongwrong")))?.status, 401, "wrong key");
    assert.equal((await route(get("/api/v1/clinic/x", key)))?.status, 401, "revoked");
  }
});

test("the clinic API reads only the key's clinic, logs each use, and never returns card data", async () => {
  const key = "revos_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  mock.method(prisma.clinicApiKey, "findUnique", async () => ({ id: "k-2", clinicId: "clinic-9", revokedAt: null, lastUsedAt: new Date() }));
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));
  const subs = mock.method(prisma.subscription, "findMany", async () => [
    { id: "s-1", status: "active", amountCents: 26_014, frequency: "monthly", startOn: new Date("2026-11-01T00:00:00Z"), nextPaymentOn: new Date("2027-01-01T00:00:00Z"), cancelledAt: null, cancelReason: null, createdAt: new Date("2026-10-01T00:00:00Z"), customer: { id: "cust-1", firstName: "Pat", lastName: "Example" } },
  ]);
  const res = await apiSubscriptions(get("/api/v1/clinic/subscriptions?status=active", key));
  assert.equal(res.status, 200);
  const where = (subs.mock.calls[0].arguments[0] as { where: { clinicId: string } }).where;
  assert.equal(where.clinicId, "clinic-9");
  const body = (await res.json()) as { data: Record<string, unknown>[]; nextCursor: string | null };
  assert.deepEqual(body.data[0].patient, { id: "cust-1", name: "Pat Example" });
  assert.ok(!("paymentMethodId" in body.data[0]));
  assert.equal(body.nextCursor, null);
  const logged = audit.mock.calls.map((c) => (c.arguments[0] as { data: { action: string; targetId: string; clinicId: string } }).data);
  assert.ok(logged.some((d) => d.action === "clinic_api.request" && d.targetId === "k-2" && d.clinicId === "clinic-9"));
  assert.equal((await apiSubscriptions(get("/api/v1/clinic/subscriptions?status=everything", key)))?.status, 400);
  assert.equal((await apiEarnings(get("/api/v1/clinic/earnings?from=2026-12-31&to=2026-12-01", key)))?.status, 400, "from after to");
});

test("API use is audited once per key, endpoint and minute, with the previous minute's count", async () => {
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));
  const t0 = Date.UTC(2026, 11, 15, 15, 0, 0);
  for (let i = 0; i < 5; i++) await auditUse("k-9", "clinic-1", "payments", t0 + i * 1_000);
  await auditUse("k-9", "clinic-1", "earnings", t0 + 2_000);
  await auditUse("k-9", "clinic-1", "payments", t0 + 61_000);
  const rows = audit.mock.calls.map((c) => (c.arguments[0] as { data: { metadata: string } }).data);
  assert.equal(rows.length, 3, "payments, earnings, then payments in the next minute");
  assert.equal(JSON.parse(rows[2].metadata).previousCalls, 5);
});

test("a payout run's payout can't be deleted from Reports; reopen the run instead", async () => {
  signedIn(as("BILLING_DEPT", null));
  mock.method(prisma.clinicPayout, "findUnique", async () => ({ id: "po-1", payoutRun: { id: "run-1" } }));
  const del = mock.method(prisma.clinicPayout, "delete", async () => ({}));
  assert.equal((await deletePayout(req(), ctx({ id: "po-1" })))?.status, 409);
  assert.equal(del.mock.callCount(), 0);
  mock.restoreAll();
  mock.method(prisma.auditLog, "create", async () => ({}));
  signedIn(as("SUPER_ADMIN", null));
  mock.method(prisma.clinicPayout, "findUnique", async () => ({ id: "po-2", payoutRun: null }));
  mock.method(prisma.clinicPayout, "delete", async () => ({}));
  assert.equal((await deletePayout(req(), ctx({ id: "po-2" })))?.status, 200, "a payout logged by hand still can be");
});

test("Reports can't log a payout by hand for days a clinic's payout runs pay; earlier days still can", async () => {
  signedIn(as("SUPER_ADMIN", null));
  mock.method(prisma.payoutRun, "findFirst", async () => ({ periodStart: new Date("2026-12-01T12:00:00Z") }));
  const create = mock.method(prisma.clinicPayout, "create", async () => ({ id: "po-9" }));
  const covered = await logPayout(req({ clinicId: "clinic-1", amount: "500", paidOn: "2026-12-05" }));
  assert.equal(covered?.status, 409);
  assert.equal(((await covered?.json()) as { code?: string }).code, "covered_by_payout_runs");
  assert.equal(create.mock.callCount(), 0);
  assert.equal((await logPayout(req({ clinicId: "clinic-1", amount: "500", paidOn: "2026-11-20" })))?.status, 201, "before its runs start");
  assert.equal((await logPayout(req({ clinicId: "clinic-1", amount: "500", paidOn: "12/05/2026" })))?.status, 400);
});

test("a clinic or patient with settled payouts can't be deleted (the history would cascade away)", async () => {
  signedIn(as("SUPER_ADMIN", "clinic-1"));
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-1", name: "C", slug: "c" }));
  mock.method(prisma.payoutRun, "count", async () => 1);
  mock.method(prisma.clinicInvoice, "count", async () => 0);
  const delClinic = mock.method(prisma.clinic, "delete", async () => ({}));
  assert.equal((await deleteClinic(req(), { params: Promise.resolve({ id: "clinic-1" }) }))?.status, 409);
  assert.equal(delClinic.mock.callCount(), 0);
  mock.method(prisma.customer, "findFirst", async () => ({ id: "cust-1", email: null, firstName: "P", lastName: "X" }));
  mock.method(prisma.payoutLine, "count", async () => 2);
  mock.method(prisma.payrollLine, "count", async () => 0);
  const delPatient = mock.method(prisma.customer, "delete", async () => ({}));
  assert.equal((await deletePatient(req(), ctx({ id: "cust-1" })))?.status, 409);
  assert.equal(delPatient.mock.callCount(), 0);
});

test("the workbook import refuses a request over 8 MB before reading it", async () => {
  signedIn(as("SUPER_ADMIN", null));
  const big = new Request("http://localhost/api/test", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(9 * 1024 * 1024) }, body: "{}" });
  assert.equal((await importWorkbook(big))?.status, 413);
});

test("the earnings CSV is clinic admins only", async () => {
  signedIn(as("PROVIDER"));
  assert.equal((await earningsCsv(get("/api/clinic/earnings/csv?p=all")))?.status, 403);
  signedIn(null);
  assert.equal((await earningsCsv(get("/api/clinic/earnings/csv?p=all")))?.status, 401);
});
