import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { POST as event } from "../app/api/events/route";

// The signed-in events route: whitelisted actions only, one AuditLog row each.
const nextAuth = createRequire(import.meta.url)("next-auth/next");
const request = (body: unknown) =>
  new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify(body) });

let restorePrisma: () => void;
let rows: Record<string, unknown>[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  rows = [];
  mock.method(prisma.auditLog, "create", async (args: { data: Record<string, unknown> }) => {
    rows.push(args.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("signed-out callers are refused and nothing is written", async () => {
  mock.method(nextAuth, "getServerSession", async () => null);
  const res = await event(request({ action: "ui.assign_clinic.select" }));
  assert.equal(res.status, 401);
  assert.equal(rows.length, 0);
});

test("a listed event is recorded with who sent it; anything else is refused", async () => {
  mock.method(nextAuth, "getServerSession", async () => ({ user: { id: "u-events-1", originalRole: "SUPER_ADMIN" } }));
  const ok = await event(request({ action: "ui.assign_clinic.error", target: "cust-1", detail: "Clinic not found" }));
  assert.equal(ok.status, 204);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "ui.assign_clinic.error");
  assert.equal(rows[0].actorId, "u-events-1");
  assert.equal(rows[0].targetId, "cust-1");
  assert.equal((await event(request({ action: "ui.made_up.event" }))).status, 400);
  assert.equal((await event(request({ action: "ui.assign_clinic.select", detail: "x".repeat(121) }))).status, 400);
  assert.equal(rows.length, 1);
});

test("one user is limited to 120 events a minute", async () => {
  mock.method(nextAuth, "getServerSession", async () => ({ user: { id: "u-events-flood", originalRole: "CLINIC_ADMIN" } }));
  const codes: number[] = [];
  for (let i = 0; i < 122; i++) codes.push((await event(request({ action: "ui.assign_clinic.select" }))).status);
  assert.equal(codes.filter((c) => c === 204).length, 120);
  assert.equal(codes.at(-1), 429);
});

test("clinic switcher and Admin → Users clinic editor events are recorded with the active clinic", async () => {
  mock.method(nextAuth, "getServerSession", async () => ({
    user: { id: "u-events-switch", originalRole: "PROVIDER", effectiveClinicId: "clinic-b" },
  }));
  for (const action of [
    "ui.clinic_switcher.open",
    "ui.clinic_switcher.dismiss",
    "ui.clinic_switcher.error",
    "ui.admin_user_clinics.open",
    "ui.admin_user_clinics.cancel",
    "ui.admin_user_clinics.error",
  ]) {
    assert.equal((await event(request({ action, target: "clinic-b" }))).status, 204, action);
  }
  assert.equal(rows.length, 6);
  assert.ok(rows.every((r) => r.clinicId === "clinic-b"));
});
