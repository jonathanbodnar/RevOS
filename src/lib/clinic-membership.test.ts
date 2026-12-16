import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { memoryDb, type MemoryDb } from "./test-helpers/memory-db";
import { authOptions } from "./auth";
import { requireClinicAdminContext, requireClinicContext } from "./session";
import {
  denyProvider,
  requireClinicAdminApi,
  requireClinicApi,
  requireSuperAdminClinicApi,
} from "./api-guard";
import { customerScopeWhere } from "./roles";
import { staffAtClinicWhere } from "./clinic-membership";
import { POST as addNote } from "../app/api/clinic/customers/[id]/notes/route";
import { PUT as setProviders } from "../app/api/clinic/customers/[id]/providers/route";
import { POST as addTeamMember } from "../app/api/clinic/team/route";
import { PATCH as editTeamMember } from "../app/api/clinic/team/[id]/route";
import { PUT as setClinics } from "../app/api/admin/users/[id]/clinics/route";

// One login across clinics: the real NextAuth callbacks, guards and routes,
// with the session provider mocked and the database in memory.
const nextAuth = createRequire(import.meta.url)("next-auth/next");

let restorePrisma: () => void;
let db: MemoryDb;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  db = memoryDb(["user", "clinicMembership", "clinic", "auditLog"], {
    seed: {
      clinic: [
        { id: "clinic-a", name: "Alpha" },
        { id: "clinic-b", name: "Beta" },
        { id: "clinic-c", name: "Gamma" },
      ],
      user: [
        // A provider at Alpha (home) and Beta.
        { id: "amber", email: "amber@x.test", role: "PROVIDER", clinicId: "clinic-a" },
        // Ops: clinic admin at Alpha (home), provider at Beta.
        { id: "ops", email: "ops@x.test", role: "CLINIC_ADMIN", clinicId: "clinic-a" },
        // One clinic only.
        { id: "solo", email: "solo@x.test", role: "CLINIC_ADMIN", clinicId: "clinic-c" },
        { id: "alpha-admin", email: "admin@alpha.test", role: "CLINIC_ADMIN", clinicId: "clinic-a" },
        { id: "root", email: "root@x.test", role: "SUPER_ADMIN", clinicId: null },
      ],
      clinicMembership: [
        { userId: "amber", clinicId: "clinic-b", role: "PROVIDER" },
        { userId: "ops", clinicId: "clinic-b", role: "PROVIDER" },
      ],
    },
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const jwtCallback = authOptions.callbacks!.jwt!;
const sessionCallback = authOptions.callbacks!.session!;

/** Sign in as a seeded user (what `authorize` hands the JWT callback). */
async function signIn(userId: string): Promise<JWT> {
  const u = db.rows("user", { id: userId })[0];
  return (await jwtCallback({
    token: {},
    user: { id: u.id, role: u.role, clinicId: u.clinicId, lastClinicId: u.lastClinicId },
    account: null,
    trigger: "signIn",
  } as never)) as JWT;
}

/** One request with this token (optionally an `update()`): JWT callback, then session callback. */
async function request(token: JWT, update?: Record<string, unknown>): Promise<{ token: JWT; session: Session }> {
  const next = (await jwtCallback({
    token: { ...token },
    ...(update ? { trigger: "update", session: update } : {}),
  } as never)) as JWT;
  const session = (await sessionCallback({
    session: { user: { email: "someone@x.test" }, expires: "" },
    token: next,
  } as never)) as Session;
  return { token: next, session };
}

/** Make the guards see this session. */
function as(session: Session | null) {
  mock.method(nextAuth, "getServerSession", async () => session);
}

const audits = (action: string) => db.rows("auditLog", { action });
/** AuditLog metadata is stored as a JSON string. */
const meta = (row: Record<string, unknown>) => JSON.parse(String(row.metadata ?? "{}"));

/** Where a page guard sends this session, or null if it lets them in. */
async function redirectOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) throw e;
    return digest.split(";")[2];
  }
}

test("sign-in starts at home, or at the last clinic while they still work there", async () => {
  let { session } = await request(await signIn("amber"));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  assert.equal(session.user.originalRole, "PROVIDER");

  db.tables.user.find((u) => u.id === "ops")!.lastClinicId = "clinic-b";
  ({ session } = await request(await signIn("ops")));
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.originalRole, "PROVIDER", "the role at Beta");
  assert.equal(session.user.role, "PROVIDER");
  assert.equal(session.user.clinicId, "clinic-a", "home stays Alpha");
  assert.equal(session.user.homeRole, "CLINIC_ADMIN");

  // A last clinic they no longer work at: home, quietly.
  db.tables.user.find((u) => u.id === "ops")!.lastClinicId = "clinic-c";
  ({ session } = await request(await signIn("ops")));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
  assert.equal(audits("clinic_membership.switch_denied").length, 0);
});

test("switching sets the clinic and the role there, is logged from → to, and is remembered", async () => {
  let token = await signIn("ops");
  let session: Session;
  ({ token, session } = await request(token, { clinicId: "clinic-b" }));
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.originalRole, "PROVIDER");
  const [row] = audits("clinic_membership.switch");
  assert.equal(row.actorId, "ops");
  assert.equal(row.clinicId, "clinic-b");
  assert.deepEqual(meta(row), { from: "clinic-a", to: "clinic-b", fromRole: "CLINIC_ADMIN", toRole: "PROVIDER" });
  assert.equal(db.rows("user", { id: "ops" })[0].lastClinicId, "clinic-b");

  // The next ordinary request stays there.
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-b");

  // And back home (by id, or null).
  ({ token, session } = await request(token, { clinicId: null }));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
  assert.equal(audits("clinic_membership.switch").length, 2);
  // Asking for the clinic they're in already isn't a switch.
  await request(token, { clinicId: "clinic-a" });
  assert.equal(audits("clinic_membership.switch").length, 2);
});

test("a forged update({ clinicId }) for a clinic they don't work at is ignored", async () => {
  let { token, session } = await request(await signIn("ops"), { clinicId: "clinic-b" });
  assert.equal(session.user.effectiveClinicId, "clinic-b");

  ({ token, session } = await request(token, { clinicId: "clinic-c" }));
  assert.equal(session.user.effectiveClinicId, "clinic-b", "stays where it was");
  assert.equal(session.user.originalRole, "PROVIDER");
  const [denied] = audits("clinic_membership.switch_denied");
  assert.equal(denied.targetId, "clinic-c");
  assert.equal(db.rows("user", { id: "ops" })[0].lastClinicId, "clinic-b", "not remembered");

  // Operator objects, numbers and arrays never reach a query.
  for (const forged of [{ not: "" }, { in: ["clinic-c"] }, 7, ["clinic-c"], "", "x".repeat(65)]) {
    ({ token, session } = await request(token, { clinicId: forged }));
    assert.equal(session.user.effectiveClinicId, "clinic-b", JSON.stringify(forged));
  }
  assert.equal(audits("clinic_membership.switch_denied").length, 7);

  // One clinic only: nothing to switch to.
  ({ session } = await request(await signIn("solo"), { clinicId: "clinic-a" }));
  assert.equal(session.user.effectiveClinicId, "clinic-c");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");

  // Super admins don't switch this way (they impersonate).
  ({ session } = await request(await signIn("root"), { clinicId: "clinic-a" }));
  assert.equal(session.user.effectiveClinicId, null);
  assert.equal(session.user.originalRole, "SUPER_ADMIN");
});

test("removing a membership takes effect on the next request", async () => {
  let { token, session } = await request(await signIn("ops"), { clinicId: "clinic-b" });
  assert.equal(session.user.effectiveClinicId, "clinic-b");

  db.tables.clinicMembership.splice(
    db.tables.clinicMembership.findIndex((m) => m.userId === "ops"),
    1,
  );
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-a", "back home");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
  as(session);
  const guard = await requireClinicApi();
  assert.ok(!("error" in guard));
  assert.equal(guard.clinicId, "clinic-a");
});

test("a changed role at a clinic, or a moved home clinic, applies on the next request", async () => {
  let { token, session } = await request(await signIn("amber"), { clinicId: "clinic-b" });
  assert.equal(session.user.originalRole, "PROVIDER");
  db.tables.clinicMembership.find((m) => m.userId === "amber")!.role = "CLINIC_ADMIN";
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");

  // Home moves from Alpha to Gamma (Alpha dropped) while they're at Alpha.
  ({ token, session } = await request(token, { clinicId: "clinic-a" }));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  db.tables.user.find((u) => u.id === "amber")!.clinicId = "clinic-c";
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-c");
  assert.equal(session.user.clinicId, "clinic-c");
  assert.equal(session.user.originalRole, "PROVIDER");
});

test("if the login can't be read, that request gets no session (never the token's role), and the same token works once it can", async () => {
  const { token } = await request(await signIn("ops"), { clinicId: "clinic-b" });
  mock.method(console, "error", () => {});
  const realUser = Reflect.get(prisma, "user");
  const realMembership = Reflect.get(prisma, "clinicMembership");
  Reflect.set(prisma, "user", {
    findUnique: async () => {
      throw new Error("connection refused");
    },
  });
  let after = await request(token);
  assert.equal(after.session.user, undefined, "no session this request");
  assert.equal(after.token.unverified, true);
  assert.equal(after.token.uid, "ops", "the token is kept");
  // Same when only the membership can't be read.
  Reflect.set(prisma, "user", realUser);
  Reflect.set(prisma, "clinicMembership", {
    findUnique: async () => {
      throw new Error("connection refused");
    },
  });
  after = await request(after.token);
  assert.equal(after.session.user, undefined);

  // The database is back: the very same token works, still at Beta.
  Reflect.set(prisma, "clinicMembership", realMembership);
  after = await request(after.token);
  assert.equal(after.token.unverified, undefined);
  assert.equal(after.session.user.effectiveClinicId, "clinic-b");
  assert.equal(after.session.user.originalRole, "PROVIDER");
});

test("super admin impersonation is unchanged; nobody else can impersonate", async () => {
  let { session } = await request(await signIn("root"), { impersonatingClinicId: "clinic-b" });
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.impersonating, true);
  assert.equal(session.user.originalRole, "SUPER_ADMIN");

  ({ session } = await request(await signIn("ops"), { impersonatingClinicId: "clinic-c" }));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  assert.equal(session.user.impersonating, false);
});

test("every clinic-scoped guard follows the active clinic and the role there", async () => {
  // Ops at Alpha: clinic admin.
  let { token, session } = await request(await signIn("ops"));
  as(session);
  assert.equal((await requireClinicContext()).clinicId, "clinic-a");
  assert.equal(await redirectOf(() => requireClinicAdminContext()), null);
  let api = await requireClinicApi();
  assert.ok(!("error" in api) && api.clinicId === "clinic-a");
  assert.ok(!("error" in (await requireClinicAdminApi())));
  assert.equal(denyProvider(session), null);
  assert.ok("error" in (await requireSuperAdminClinicApi()));
  assert.deepEqual(customerScopeWhere(session.user, "clinic-a"), { clinicId: "clinic-a" });

  // Ops at Beta: provider.
  ({ token, session } = await request(token, { clinicId: "clinic-b" }));
  as(session);
  assert.equal((await requireClinicContext()).clinicId, "clinic-b");
  assert.equal(await redirectOf(() => requireClinicAdminContext()), "/clinic");
  api = await requireClinicApi();
  assert.ok(!("error" in api) && api.clinicId === "clinic-b");
  const adminApi = await requireClinicAdminApi();
  assert.equal(adminApi.error?.status, 403);
  assert.equal(denyProvider(session)?.status, 403);
  assert.deepEqual(customerScopeWhere(session.user, "clinic-b"), {
    clinicId: "clinic-b",
    providerAssignments: { some: { providerId: "ops" } },
  });
  void token;
});

test("provider-only scoping in a real route uses the active clinic", async () => {
  const { session } = await request(await signIn("ops"), { clinicId: "clinic-b" });
  as(session);
  const lookup = mock.method(prisma.customer, "findFirst", async () => null);
  const res = await addNote(
    new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ body: "Seen today" }) }),
    { params: Promise.resolve({ id: "patient-at-alpha" }) },
  );
  assert.equal(res?.status, 404);
  assert.deepEqual(lookup.mock.calls[0].arguments[0]?.where, {
    id: "patient-at-alpha",
    clinicId: "clinic-b",
    providerAssignments: { some: { providerId: "ops" } },
  });

  // A provider at the active clinic can't manage assignments or the team there.
  const ctx = { params: Promise.resolve({ id: "patient-at-beta" }) };
  assert.equal((await setProviders(new Request("http://localhost/x", { method: "PUT", body: "{}" }), ctx))?.status, 403);
  const add = await addTeamMember(
    new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ name: "New Admin", email: "new@beta.test", password: "longenough" }),
    }),
  );
  assert.equal(add?.status, 403);
  assert.equal(db.rows("user", { email: "new@beta.test" }).length, 0);
});

test("assigning providers accepts those who work at the active clinic through a membership", async () => {
  const { session } = await request(await signIn("alpha-admin"));
  as(session);
  mock.method(prisma.customer, "findFirst", async () => ({ id: "patient-1" }));
  const find = mock.method(prisma.user, "findMany", async () => []);
  mock.method(prisma, "$transaction", async () => undefined);
  const res = await setProviders(
    new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ providerIds: ["amber"] }) }),
    { params: Promise.resolve({ id: "patient-1" }) },
  );
  assert.equal(res?.status, 200);
  assert.deepEqual(find.mock.calls[0].arguments[0]?.where, {
    id: { in: ["amber"] },
    ...staffAtClinicWhere("clinic-a", "PROVIDER"),
  });
  assert.deepEqual(staffAtClinicWhere("clinic-a", "PROVIDER"), {
    OR: [
      { clinicId: "clinic-a", role: "PROVIDER" },
      { clinicMemberships: { some: { clinicId: "clinic-a", role: "PROVIDER" } } },
    ],
  });
});

test("a clinic admin can't change a login that also works at other clinics", async () => {
  const { session } = await request(await signIn("alpha-admin"));
  as(session);
  const patch = (id: string) =>
    editTeamMember(new Request("http://localhost/x", { method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }), {
      params: Promise.resolve({ id }),
    });
  const shared = await patch("ops");
  assert.equal(shared?.status, 403);
  assert.equal(db.rows("user", { id: "ops" })[0].name, null);
  db.tables.user.push({ id: "plain", email: "plain@alpha.test", role: "CLINIC_ADMIN", clinicId: "clinic-a", isActive: true, name: null });
  assert.equal((await patch("plain"))?.status, 200);
  assert.equal(db.rows("user", { id: "plain" })[0].name, "Renamed");
});

// ── Admin → Users: "Also works at" ──────────────────────────────────────────

const admin = { user: { id: "root", originalRole: "SUPER_ADMIN" } } as unknown as Session;
const put = (userId: string, body: unknown) =>
  setClinics(new NextRequest("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: userId }),
  });
const memberships = (userId: string) =>
  db
    .rows("clinicMembership", { userId })
    .map((m) => `${m.clinicId}:${m.role}`)
    .sort();

test("only super admins set someone's clinics, and only for clinic admins and providers", async () => {
  const { session } = await request(await signIn("alpha-admin"));
  as(session);
  assert.equal((await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", clinics: [] })).status, 403);
  as(admin);
  assert.equal((await put("root", { homeClinicId: "clinic-a", homeRole: "CLINIC_ADMIN", clinics: [] })).status, 400);
  // Memberships hold clinic admin or provider only.
  assert.equal(
    (await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", clinics: [{ clinicId: "clinic-a", role: "SUPER_ADMIN" }] })).status,
    400,
  );
  assert.equal(
    (await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", clinics: [{ clinicId: "clinic-a", role: "PROVIDER" }, { clinicId: "clinic-a", role: "CLINIC_ADMIN" }] })).status,
    400,
    "a clinic listed twice",
  );
  assert.equal((await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", clinics: [{ clinicId: "nope-clinic", role: "PROVIDER" }] })).status, 404);
  assert.deepEqual(memberships("solo"), []);
});

test("adding, changing and removing clinics writes one audit row each, under that clinic", async () => {
  as(admin);
  let res = await put("solo", {
    homeClinicId: "clinic-c",
    homeRole: "CLINIC_ADMIN",
    // The home clinic in the list is ignored: it counts on its own.
    clinics: [{ clinicId: "clinic-a", role: "PROVIDER" }, { clinicId: "clinic-b", role: "CLINIC_ADMIN" }, { clinicId: "clinic-c", role: "PROVIDER" }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(memberships("solo"), ["clinic-a:PROVIDER", "clinic-b:CLINIC_ADMIN"]);
  const adds = audits("clinic_membership.add");
  assert.deepEqual(adds.map((r) => [r.clinicId, r.targetId, meta(r).role]).sort(), [
    ["clinic-a", "solo", "PROVIDER"],
    ["clinic-b", "solo", "CLINIC_ADMIN"],
  ]);
  assert.equal(db.rows("clinicMembership", { userId: "solo", clinicId: "clinic-a" })[0].createdById, "root");

  res = await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", clinics: [{ clinicId: "clinic-a", role: "CLINIC_ADMIN" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(memberships("solo"), ["clinic-a:CLINIC_ADMIN"]);
  const [roleSet] = audits("clinic_membership.role_set");
  assert.equal(roleSet.clinicId, "clinic-a");
  assert.deepEqual(meta(roleSet), { from: "PROVIDER", to: "CLINIC_ADMIN" });
  const [removed] = audits("clinic_membership.remove");
  assert.equal(removed.clinicId, "clinic-b");

  // The home role is set the same way.
  await put("solo", { homeClinicId: "clinic-c", homeRole: "PROVIDER", clinics: [{ clinicId: "clinic-a", role: "CLINIC_ADMIN" }] });
  assert.equal(db.rows("user", { id: "solo" })[0].role, "PROVIDER");
  assert.deepEqual(meta(audits("clinic_membership.role_set")[1]), { from: "CLINIC_ADMIN", to: "PROVIDER", home: true });
});

test("moving the home clinic keeps or drops the old one per the checkbox", async () => {
  as(admin);
  // The choice is required.
  assert.equal((await put("solo", { homeClinicId: "clinic-a", homeRole: "CLINIC_ADMIN", clinics: [] })).status, 400);
  assert.equal(db.rows("user", { id: "solo" })[0].clinicId, "clinic-c");

  // Kept: Gamma stays, with the role they had there.
  let res = await put("solo", { homeClinicId: "clinic-a", homeRole: "PROVIDER", keepOldHome: true, clinics: [] });
  assert.equal(res.status, 200);
  assert.equal(db.rows("user", { id: "solo" })[0].clinicId, "clinic-a");
  assert.equal(db.rows("user", { id: "solo" })[0].role, "PROVIDER");
  assert.deepEqual(memberships("solo"), ["clinic-c:CLINIC_ADMIN"]);
  const [moved] = audits("user.home_clinic.set");
  assert.deepEqual(meta(moved), { from: "clinic-c", to: "clinic-a", fromRole: "CLINIC_ADMIN", toRole: "PROVIDER", keptOld: true });

  // Dropped: moving to Beta without keeping Alpha.
  res = await put("solo", { homeClinicId: "clinic-b", homeRole: "PROVIDER", keepOldHome: false, clinics: [{ clinicId: "clinic-c", role: "CLINIC_ADMIN" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(memberships("solo"), ["clinic-c:CLINIC_ADMIN"]);

  // Moving home onto a clinic they already work at: that row becomes home,
  // which isn't logged as lost access.
  res = await put("solo", { homeClinicId: "clinic-c", homeRole: "CLINIC_ADMIN", keepOldHome: false, clinics: [{ clinicId: "clinic-c", role: "CLINIC_ADMIN" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(memberships("solo"), []);
  assert.equal(audits("clinic_membership.remove").length, 0);

  // And the person's very next request follows the move.
  db.tables.user.find((u) => u.id === "solo")!.lastClinicId = null;
  const { session } = await request(await signIn("solo"));
  assert.equal(session.user.effectiveClinicId, "clinic-c");
});
