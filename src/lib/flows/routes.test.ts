/**
 * Who may use the flows' routes: Admin → Flows (pause, settings, fees) is for
 * super admins only, and the flows cron needs CRON_SECRET. The real handlers
 * and guards run; the session and database are mocked.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { POST as pause } from "../../app/api/admin/flows/pause/route";
import { PUT as saveSettings } from "../../app/api/admin/flows/settings/[clinicId]/route";
import { POST as feeDecision } from "../../app/api/admin/flows/fees/[id]/route";
import { GET as flowsCron } from "../../app/api/cron/flows/route";
import { POST as event } from "../../app/api/events/route";

const nextAuth = createRequire(import.meta.url)("next-auth/next");
const admin = { user: { id: "admin", originalRole: "SUPER_ADMIN" } };
const request = (body: unknown, method = "POST") => new NextRequest("http://localhost/api/test", { method, body: JSON.stringify(body) });
/** A route's response (the handlers always answer). */
async function call(p: Promise<Response | undefined | void>): Promise<Response> {
  const r = await p;
  assert.ok(r, "the route answered");
  return r;
}

let restorePrisma: () => void;
let audit: Record<string, unknown>[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audit = [];
  mock.method(prisma.auditLog, "create", async (a: { data: Record<string, unknown> }) => {
    audit.push(a.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("Admin → Flows routes refuse anyone but a super admin, before touching anything", async () => {
  for (const session of [null, { user: { id: "u", originalRole: "CLINIC_ADMIN" } }, { user: { id: "u", originalRole: "BILLING_DEPT" } }]) {
    mock.method(nextAuth, "getServerSession", async () => session);
    const results = [
      await call(pause(request({ clinicId: "clinic-a", flow: "winback", paused: true }))),
      await call(saveSettings(request({ preChargeDays: 2 }, "PUT"), { params: Promise.resolve({ clinicId: "clinic-a" }) })),
      await call(feeDecision(request({ action: "approve" }), { params: Promise.resolve({ id: "fee-1" }) })),
    ];
    for (const r of results) assert.ok([401, 403].includes(r.status), String(r.status));
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
  }
});

test("pausing a flow saves it for that clinic and logs who did it", async () => {
  mock.method(nextAuth, "getServerSession", async () => admin);
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a" }));
  mock.method(prisma.clinicFlowSettings, "findUnique", async () => ({ clinicId: "clinic-a", pausedFlows: ["receipt"] }));
  const upsert = mock.method(prisma.clinicFlowSettings, "upsert", async () => ({}));
  const res = await call(pause(request({ clinicId: "clinic-a", flow: "winback", paused: true })));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data.pausedFlows.sort(), ["receipt", "winback"]);
  assert.deepEqual((upsert.mock.calls[0].arguments[0] as { update: { pausedFlows: string[] } }).update.pausedFlows.sort(), ["receipt", "winback"]);
  assert.ok(audit.some((a) => a.action === "flow.pause" && a.actorId === "admin"));
  // A flow that doesn't exist is refused.
  assert.equal((await call(pause(request({ clinicId: "clinic-a", flow: "spam", paused: true })))).status, 400);
});

test("settings: a template that breaks the texting rules isn't saved; bad card request days are refused", async () => {
  mock.method(nextAuth, "getServerSession", async () => admin);
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a" }));
  mock.method(prisma.clinicFlowSettings, "findUnique", async () => null);
  mock.method(prisma.callCenterSettings, "findUnique", async () => null);
  const upsert = mock.method(prisma.clinicFlowSettings, "upsert", async () => ({}));
  const ctx = { params: Promise.resolve({ clinicId: "clinic-a" }) };
  const bad = await call(saveSettings(request({ templates: { welcome: "Hi {{firstName}}!" } }, "PUT"), ctx));
  assert.equal(bad.status, 400);
  const body = await bad.json();
  assert.ok(body.problems.welcome.length > 0);
  assert.equal((await call(saveSettings(request({ cardRequestDays: [0, 5, 2] }, "PUT"), ctx))).status, 400);
  assert.equal((await call(saveSettings(request({ noShowFeeCents: 9999999 }, "PUT"), ctx))).status, 400);
  assert.equal(upsert.mock.callCount(), 0);
  const ok = await call(saveSettings(request({ preChargeDays: 2, callScript: "Hi, this is Premier Wellness calling for Oak Clinic." }, "PUT"), ctx));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).data.changed.sort(), ["callScript", "preChargeDays"]);
  assert.ok(audit.some((a) => a.action === "flow.settings.update"));
});

test("the flows cron is off without CRON_SECRET and refuses a wrong secret", async () => {
  const prev = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    assert.equal((await flowsCron(new Request("http://localhost/api/cron/flows"))).status, 503);
    process.env.CRON_SECRET = "s3cret";
    assert.equal((await flowsCron(new Request("http://localhost/api/cron/flows", { headers: { authorization: "Bearer nope" } }))).status, 401);
  } finally {
    if (prev === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prev;
  }
});

test("the flows' page events are accepted (and recorded) by the events route", async () => {
  mock.method(nextAuth, "getServerSession", async () => admin);
  for (const action of ["ui.admin_flows.pause", "ui.admin_flows.fee", "ui.admin_flow_settings.save", "ui.customer_texts.open"]) {
    const res = await event(new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify({ action, target: "x", detail: "y" }) }));
    assert.equal(res.status, 204, action);
  }
  assert.equal(audit.length, 4);
});
