import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { GET as teamList, POST as teamAdd } from "../app/api/clinic/team/route";
import { DELETE as teamRemove, PATCH as teamEdit } from "../app/api/clinic/team/[id]/route";
import { POST as linkCreate } from "../app/api/clinic/payment-links/route";
import { DELETE as linkDelete } from "../app/api/clinic/payment-links/[id]/route";
import { DELETE as logoRemove, POST as logoSet } from "../app/api/clinic/settings/logo/route";

// Clinic-wide admin routes (team, clinic payment links, logo) must refuse
// providers: a provider could otherwise create a clinic admin login for
// themselves. The real handlers run; the session and database are mocked.
const nextAuth = createRequire(import.meta.url)("next-auth/next");
const as = (originalRole: string) => ({
  user: { id: `u-${originalRole}`, originalRole, effectiveClinicId: "clinic-1" },
});
const req = (body: unknown = {}) => new Request("http://localhost/api/test", { method: "POST", body: JSON.stringify(body) });
const idCtx = { params: Promise.resolve({ id: "x" }) };

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const calls = () => [
  ["team list", () => teamList()],
  ["team add", () => teamAdd(req({ email: "new@clinic.test", name: "New Admin", password: "longenoughpw1" }))],
  ["team edit", () => teamEdit(req({ isActive: false }), idCtx)],
  ["team remove", () => teamRemove(req(), idCtx)],
  ["clinic payment link create", () => linkCreate(req({}))],
  ["clinic payment link delete", () => linkDelete(req(), idCtx)],
  ["logo set", () => logoSet(req({ logo: "data:image/png;base64,AAAA" }))],
  ["logo remove", () => logoRemove()],
] as const;

test("providers are refused on clinic-wide admin routes, before any database write", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("PROVIDER"));
  const userCreate = mock.method(prisma.user, "create", async () => ({}));
  const clinicUpdate = mock.method(prisma.clinic, "update", async () => ({}));
  for (const [name, call] of calls()) {
    const res = await call();
    assert.equal(res?.status, 403, name);
  }
  assert.equal(userCreate.mock.callCount(), 0);
  assert.equal(clinicUpdate.mock.callCount(), 0);
});

test("signed-out callers get 401; clinic admins get past the guard", async () => {
  mock.method(nextAuth, "getServerSession", async () => null);
  for (const [name, call] of calls()) assert.equal((await call())?.status, 401, name);

  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.clinic, "update", async () => ({ id: "clinic-1", logoUrl: null }));
  assert.equal((await logoRemove())?.status, 200);
});
