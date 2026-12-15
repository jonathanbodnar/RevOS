import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { POST as forward } from "../../app/api/clinic/customers/[id]/cancel-requests/route";
import { PATCH as editRequest } from "../../app/api/admin/cancel-requests/[id]/route";
import { POST as saveAttempt } from "../../app/api/admin/cancel-requests/[id]/save-attempt/route";
import { POST as decide } from "../../app/api/admin/cancel-requests/[id]/decide/route";
import { POST as close } from "../../app/api/admin/cancel-requests/[id]/close/route";
import { POST as importTab } from "../../app/api/admin/cancel-requests/import/route";
import { POST as undoImport } from "../../app/api/admin/cancel-requests/import/[importId]/undo/route";
import { PATCH as workAnomaly } from "../../app/api/admin/anomalies/[id]/route";
import { POST as runAnomalies } from "../../app/api/admin/anomalies/run/route";
import { PATCH as settings } from "../../app/api/admin/churn-settings/route";
import { GET as cron } from "../../app/api/cron/churn/route";
import { POST as event } from "../../app/api/events/route";

// Who may use the churn routes: decisions, imports, anomalies and settings are
// super admin only; clinic admins and providers may only forward a request,
// and providers only for patients assigned to them. The real handlers run;
// the session and database are mocked.

const nextAuth = createRequire(import.meta.url)("next-auth/next");
const as = (originalRole: string) => ({ user: { id: `u-${originalRole}`, originalRole, effectiveClinicId: "clinic-1" } });
const req = (body: unknown = {}, method = "POST") => new Request("http://localhost/api/test", { method, body: JSON.stringify(body) });
const ctx = (id: unknown) => ({ params: Promise.resolve({ id }) }) as { params: Promise<{ id: string }> };
const importCtx = (importId: unknown) => ({ params: Promise.resolve({ importId }) }) as { params: Promise<{ importId: string }> };

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const adminCalls = () =>
  [
    ["edit", () => editRequest(req({ reason: "push" }, "PATCH"), ctx("r1"))],
    ["save attempt", () => saveAttempt(req(), ctx("r1"))],
    ["decide", () => decide(req({ outcome: "kept" }), ctx("r1"))],
    ["close", () => close(req(), ctx("r1"))],
    ["import", () => importTab(req({ clinicId: "clinic-1", commit: false, rows: [] }))],
    ["undo import", () => undoImport(req(), importCtx("i1"))],
    ["work anomaly", () => workAnomaly(req({ action: "resolve" }, "PATCH"), ctx("a1"))],
    ["run anomalies", () => runAnomalies()],
    ["settings", () => settings(req({ autoInactive: false }, "PATCH"))],
  ] as const;

test("decisions, imports, anomalies and settings: signed-out 401, every other role 403, before any database call", async () => {
  mock.method(nextAuth, "getServerSession", async () => null);
  for (const [name, call] of adminCalls()) assert.equal((await call())?.status, 401, name);
  for (const role of ["CLINIC_ADMIN", "PROVIDER", "BILLING_DEPT", "CALL_AGENT", "IMPLEMENTOR"]) {
    mock.method(nextAuth, "getServerSession", async () => as(role));
    for (const [name, call] of adminCalls()) assert.equal((await call())?.status, 403, `${role} ${name}`);
  }
});

test("query objects in path params are refused before the database", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("SUPER_ADMIN"));
  for (const id of [{ not: "" }, ["id"], null, undefined, 123, ""]) {
    assert.equal((await editRequest(req({}, "PATCH"), ctx(id)))?.status, 400);
    assert.equal((await saveAttempt(req(), ctx(id)))?.status, 400);
    assert.equal((await decide(req({ outcome: "kept" }), ctx(id)))?.status, 400);
    assert.equal((await close(req(), ctx(id)))?.status, 400);
    assert.equal((await undoImport(req(), importCtx(id)))?.status, 400);
    assert.equal((await workAnomaly(req({ action: "resolve" }, "PATCH"), ctx(id)))?.status, 400);
    assert.equal((await forward(req({}), ctx(id)))?.status, 400);
  }
});

test("bodies are checked: plan references, refund choices, settings limits, import rows", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("SUPER_ADMIN"));
  assert.equal((await decide(req({ outcome: "maybe" }), ctx("r1")))?.status, 400);
  assert.equal((await decide(req({ outcome: "cancelled", plans: [{ not: "" }] }), ctx("r1")))?.status, 400);
  assert.equal((await decide(req({ outcome: "cancelled", plans: ["charge:x"] }), ctx("r1")))?.status, 400);
  assert.equal((await decide(req({ outcome: "cancelled", refundDecision: "lots" }), ctx("r1")))?.status, 400);
  assert.equal((await settings(req({ lookbackDays: 5 }, "PATCH")))?.status, 400);
  assert.equal((await settings(req({ somethingElse: 1 }, "PATCH")))?.status, 400);
  assert.equal((await settings(req({}, "PATCH")))?.status, 400);
  assert.equal((await importTab(req({ clinicId: "clinic-1", commit: true, rows: [{ row: 1, name: "x" }] })))?.status, 400);
  assert.equal((await workAnomaly(req({ action: "delete" }, "PATCH"), ctx("a1")))?.status, 400);
});

test("forwarding: providers only reach their own patients; call center and billing can't; clinics can't pick the channel", async () => {
  const where: unknown[] = [];
  mock.method(prisma.customer, "findFirst", async (a: { where: Record<string, unknown> }) => {
    where.push(a.where);
    return null;
  });
  mock.method(nextAuth, "getServerSession", async () => as("PROVIDER"));
  assert.equal((await forward(req({ reason: "push" }), ctx("c1")))?.status, 404);
  assert.deepEqual(where[0], { id: "c1", clinicId: "clinic-1", providerAssignments: { some: { providerId: "u-PROVIDER" } } });

  for (const role of ["BILLING_DEPT", "CALL_AGENT", "IMPLEMENTOR"]) {
    mock.method(nextAuth, "getServerSession", async () => as(role));
    assert.equal((await forward(req({}), ctx("c1")))?.status, 403, role);
  }
  mock.method(nextAuth, "getServerSession", async () => null);
  assert.equal((await forward(req({}), ctx("c1")))?.status, 401);

  // A clinic admin's request always says it came from the clinic.
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.customer, "findFirst", async () => ({ id: "c1", clinicId: "clinic-1" }));
  mock.method(prisma.cancellationRequest, "findFirst", async () => null);
  mock.method(prisma.subscription, "findMany", async () => []);
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  const created = mock.method(prisma.cancellationRequest, "create", async () => ({ id: "r1" }));
  const res = await forward(req({ reason: "push", channel: "text", writtenNoticeOn: "2026-12-01" }), ctx("c1"));
  assert.equal(res?.status, 201);
  const data = (created.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.deepEqual([data.channel, data.source, data.reason, data.status], ["clinic", "clinic", "push", "open"]);
  assert.equal((await forward(req({ writtenNoticeOn: "2999-01-01" }), ctx("c1")))?.status, 400, "no future notice dates");
});

test("the churn cron needs CRON_SECRET and a known step", async () => {
  const prev = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    assert.equal((await cron(new Request("http://localhost/api/cron/churn?step=inactive")))?.status, 503);
    process.env.CRON_SECRET = "s3cret";
    assert.equal((await cron(new Request("http://localhost/api/cron/churn?step=inactive")))?.status, 401);
    const bad = new Request("http://localhost/api/cron/churn?step=all", { headers: { authorization: "Bearer s3cret" } });
    assert.equal((await cron(bad))?.status, 400);
  } finally {
    if (prev === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prev;
  }
});

test("the new page events are recorded", async () => {
  mock.method(nextAuth, "getServerSession", async () => ({ user: { id: "u-churn-events", originalRole: "SUPER_ADMIN" } }));
  for (const action of [
    "ui.cancel_request.open",
    "ui.cancel_request.cancel",
    "ui.cancel_request.error",
    "ui.admin_cancel_requests.action",
    "ui.admin_cancel_requests.error",
    "ui.admin_churn_report.download",
    "ui.admin_churn_import.action",
    "ui.admin_churn_import.error",
    "ui.admin_anomalies.action",
    "ui.admin_anomalies.error",
  ]) {
    const res = await event(new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify({ action }) }));
    assert.equal(res.status, 204, action);
  }
});
