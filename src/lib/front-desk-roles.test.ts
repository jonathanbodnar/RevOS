import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { Session } from "next-auth";
import { decode, encode, type JWT } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { memoryDb, type MemoryDb } from "./test-helpers/memory-db";
import { authOptions } from "./auth";
import { requireClinicAdminApi, requireClinicApi } from "./api-guard";
import {
  CLINIC_ROLE_SUMMARY,
  canAdministerClinic,
  clinicNavFor,
  customerScopeWhere,
  hasClinicWorkspace,
  homePathFor,
  patientPageParts,
} from "./roles";
import { SessionRefused, staffAtClinicWhere, userClinics } from "./clinic-membership";
import { GET as listTeam, POST as addTeamMember } from "../app/api/clinic/team/route";
import { DELETE as removeTeamMember, PATCH as editTeamMember } from "../app/api/clinic/team/[id]/route";
import { POST as createUser } from "../app/api/admin/users/route";
import { PUT as setClinics } from "../app/api/admin/users/[id]/clinics/route";
import { POST as event } from "../app/api/events/route";

// The front desk role: what it's called, where it lands, what it sees, and
// how clinic admins and super admins give it out (each change audited).
const nextAuth = createRequire(import.meta.url)("next-auth/next");

test("roles: home, workspace, admin powers and patient scope", () => {
  assert.equal(homePathFor("FRONT_DESK"), "/clinic/customers");
  assert.equal(homePathFor("CLINIC_ADMIN"), "/clinic");
  assert.equal(homePathFor("PROVIDER"), "/clinic");
  assert.equal(homePathFor("SUPER_ADMIN"), "/admin");

  assert.equal(hasClinicWorkspace("FRONT_DESK"), true);
  for (const role of ["BILLING_DEPT", "CALL_AGENT", "IMPLEMENTOR", "SOMETHING_NEW", null]) {
    assert.equal(hasClinicWorkspace(role), false, String(role));
  }
  assert.deepEqual(
    ["SUPER_ADMIN", "CLINIC_ADMIN", "PROVIDER", "FRONT_DESK", "BILLING_DEPT", "SOMETHING_NEW"].filter(canAdministerClinic),
    ["SUPER_ADMIN", "CLINIC_ADMIN"],
  );

  // All patients at their clinic (not just assigned ones, unlike a provider).
  const u = (originalRole: string) => ({ id: "u1", originalRole, effectiveClinicId: "clinic-1" });
  assert.deepEqual(customerScopeWhere(u("FRONT_DESK"), "clinic-1"), { clinicId: "clinic-1" });
  assert.deepEqual(customerScopeWhere(u("PROVIDER"), "clinic-1"), {
    clinicId: "clinic-1",
    providerAssignments: { some: { providerId: "u1" } },
  });
  // A role that doesn't work in clinics sees no one.
  assert.deepEqual(customerScopeWhere(u("CALL_AGENT"), "clinic-1"), { clinicId: "clinic-1", id: { in: [] } });

  assert.equal(CLINIC_ROLE_SUMMARY.FRONT_DESK, "Adds and runs cards, no refunds, plans or settings");
});

test("the front desk's sidebar is the patient list only; others are unchanged", () => {
  assert.deepEqual(clinicNavFor("FRONT_DESK"), [{ href: "/clinic/customers", label: "Patients", icon: "users" }]);
  assert.deepEqual(clinicNavFor("PROVIDER").map((n) => n.label), ["Overview", "My patients", "Training"]);
  const admin = clinicNavFor("CLINIC_ADMIN").map((n) => n.href);
  assert.equal(admin.length, 15);
  assert.ok(admin.includes("/clinic/team") && admin.includes("/clinic/settings"));
  assert.deepEqual(clinicNavFor("SUPER_ADMIN"), clinicNavFor("CLINIC_ADMIN"));
  assert.deepEqual(clinicNavFor("CALL_AGENT"), []);
});

test("the patient page: the front desk gets cards, holds, charges today and transactions only", () => {
  assert.deepEqual(patientPageParts("FRONT_DESK"), {
    view: "front_desk",
    setDefaultCard: false,
    scheduleCharge: false,
    plans: false,
    clinical: false,
    cancelRequest: false,
    assignProviders: false,
    texts: false,
  });
  // Unchanged for everyone else.
  const all = { setDefaultCard: true, scheduleCharge: true, plans: true, clinical: true, cancelRequest: true };
  assert.deepEqual(patientPageParts("CLINIC_ADMIN"), { view: "staff", ...all, assignProviders: true, texts: true });
  assert.deepEqual(patientPageParts("SUPER_ADMIN"), { view: "staff", ...all, assignProviders: true, texts: true });
  assert.deepEqual(patientPageParts("PROVIDER"), { view: "provider", ...all, assignProviders: false, texts: false });
});

test("every event the app sends is on the /api/events list", async () => {
  // src/components/track.ts's AppEvent type and the route's whitelist must agree.
  const source = readFileSync(new URL("../components/track.ts", import.meta.url), "utf8");
  const typed = [...source.matchAll(/\|\s*"(ui\.[a-z_.]+)"/g)].map((m) => m[1]);
  assert.ok(typed.includes("ui.add_card.open") && typed.includes("ui.clinic_team.role"));
  mock.method(nextAuth, "getServerSession", async () => ({ user: { id: "u-events-sync", originalRole: "FRONT_DESK", effectiveClinicId: "clinic-1" } }));
  for (const action of typed) {
    const res = await event(new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify({ action, target: "x" }) }));
    assert.equal(res?.status, 204, action);
  }
  assert.equal(db.rows("auditLog").length, typed.length);
});

// ── Logins, memberships and the role at the active clinic ───────────────────

let restorePrisma: () => void;
let db: MemoryDb;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  db = memoryDb(["user", "clinicMembership", "clinic", "auditLog"], {
    seed: {
      clinic: [
        { id: "clinic-a", name: "Alpha" },
        { id: "clinic-b", name: "Beta" },
      ],
      user: [
        { id: "desk", email: "desk@alpha.test", role: "FRONT_DESK", clinicId: "clinic-a", name: "Dee Desk" },
        { id: "boss", email: "boss@alpha.test", role: "CLINIC_ADMIN", clinicId: "clinic-a", name: "Bo Boss" },
        { id: "ops", email: "ops@alpha.test", role: "CLINIC_ADMIN", clinicId: "clinic-a", name: "Ops" },
        { id: "doc", email: "doc@alpha.test", role: "PROVIDER", clinicId: "clinic-a", name: "Doc" },
        { id: "root", email: "root@x.test", role: "SUPER_ADMIN", clinicId: null },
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

async function signIn(userId: string): Promise<JWT> {
  const u = db.rows("user", { id: userId })[0];
  return (await jwtCallback({
    token: {},
    user: { id: u.id, role: u.role, clinicId: u.clinicId, lastClinicId: u.lastClinicId },
    account: null,
    trigger: "signIn",
  } as never)) as JWT;
}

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

function as(session: Session | null) {
  mock.method(nextAuth, "getServerSession", async () => session);
}
const audits = (action: string) => db.rows("auditLog", { action });
const meta = (row: Record<string, unknown>) => JSON.parse(String(row.metadata ?? "{}"));

test("a front desk login acts at its clinic as FRONT_DESK", async () => {
  const { session } = await request(await signIn("desk"));
  assert.equal(session.user.originalRole, "FRONT_DESK");
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  as(session);
  assert.ok(!("error" in (await requireClinicApi({ allowFrontDesk: true }))));
  assert.equal(((await requireClinicApi()) as { error: Response }).error.status, 403);
  assert.equal(((await requireClinicAdminApi()) as { error: Response }).error.status, 403);
});

test("making a clinic admin front desk takes their admin powers away on their next request", async () => {
  let { token, session } = await request(await signIn("ops"));
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
  db.tables.user.find((u) => u.id === "ops")!.role = "FRONT_DESK";
  ({ token, session } = await request(token));
  assert.equal(session.user.originalRole, "FRONT_DESK");
  assert.equal(session.user.homeRole, "FRONT_DESK");
  as(session);
  assert.equal(((await requireClinicAdminApi()) as { error: Response }).error.status, 403);
  // And back.
  db.tables.user.find((u) => u.id === "ops")!.role = "CLINIC_ADMIN";
  ({ session } = await request(token));
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
});

// ── Deactivated, removed and changed logins, every request ──────────────────

const refused = (reason: string) => (e: Error) => e.name === "SessionRefused" && e.message.includes(reason);
const setUser = (id: string, patch: Record<string, unknown>) => Object.assign(db.tables.user.find((u) => u.id === id)!, patch);

test("a deactivated clinic admin is signed out on their next request", async () => {
  let { token, session } = await request(await signIn("boss"));
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
  setUser("boss", { isActive: false });
  // NextAuth turns a throw in the JWT callback into "no session": routes 401, pages /login.
  await assert.rejects(request(token), refused("inactive"));
  as(null);
  assert.equal(((await requireClinicAdminApi()) as { error: Response }).error.status, 401);
  // Reactivated: the same login works again.
  setUser("boss", { isActive: true });
  ({ token, session } = await request(token));
  assert.equal(session.user.originalRole, "CLINIC_ADMIN");
});

// Through NextAuth's own session handler (getServerSession with a request
// and response, which runs what /api/auth/session runs), to see what happens
// to the cookie. The real function, not the mocks the other tests install.
const realGetServerSession = nextAuth.getServerSession as (...args: unknown[]) => Promise<{ user?: unknown } | null>;
async function sessionCall(token: JWT): Promise<{ user: unknown; cookie: { value: string; cleared: boolean } | undefined; next: string | undefined }> {
  const secret = "test-only-secret-for-session-handler";
  const sessionToken = await encode({ token, secret });
  let setCookie: string[] = [];
  const res = {
    getHeader: (name: string) => (name === "Set-Cookie" ? setCookie : undefined),
    setHeader: (name: string, value: string[]) => {
      if (name === "Set-Cookie") setCookie = value;
    },
  };
  const req = { headers: { host: "localhost:3000" }, cookies: { "next-auth.session-token": sessionToken } };
  const session = await realGetServerSession(req, res, { ...authOptions, secret });
  const raw = setCookie.find((c) => c.startsWith("next-auth.session-token="));
  const value = raw ? decodeURIComponent(raw.split(";")[0].slice("next-auth.session-token=".length)) : undefined;
  return {
    user: session?.user,
    cookie: raw === undefined ? undefined : { value: value ?? "", cleared: !value || /Max-Age=0/i.test(raw) },
    next: value || undefined,
  };
}

test("a database blip refuses the request but keeps the cookie; the same session works after; an inactive user is signed out for good", async () => {
  const urlBefore = process.env.NEXTAUTH_URL;
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  const warn = mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
  try {
    const signedIn = await signIn("desk");
    let r = await sessionCall(signedIn);
    assert.ok(r.user, "signed in");
    assert.equal(r.cookie?.cleared, false);

    // The database can't be read: no session this request, but a cookie that
    // still carries the login (not a cleared one).
    const users = Reflect.get(prisma, "user");
    Reflect.set(prisma, "user", {
      findUnique: async () => {
        throw new Error("timeout exceeded when trying to connect");
      },
    });
    r = await sessionCall(signedIn);
    assert.equal(r.user, undefined, "refused this request");
    assert.equal(r.cookie?.cleared, false, "the session cookie is kept");
    assert.ok(r.next);
    const kept = (await decode({ token: r.next!, secret: "test-only-secret-for-session-handler" })) as JWT;
    assert.equal(kept.uid, "desk");
    assert.equal(kept.unverified, true);

    // Back up: the token from the blip works as is.
    Reflect.set(prisma, "user", users);
    r = await sessionCall(kept);
    assert.equal((r.user as { originalRole?: string })?.originalRole, "FRONT_DESK");
    assert.equal(r.cookie?.cleared, false);

    // Deactivated: signed out, and the cookie is cleared.
    setUser("desk", { isActive: false });
    r = await sessionCall(kept);
    assert.equal(r.user, undefined);
    assert.equal(r.cookie?.cleared, true, "an inactive user's cookie is cleared");
    assert.equal(warn.mock.calls.at(-1)?.arguments[0], "[auth] session refused: inactive");
  } finally {
    if (urlBefore === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = urlBefore;
  }
});

test("a refused session logs one warning line; a login that couldn't be read stays an error", () => {
  const warn = mock.method(console, "warn", () => {});
  const error = mock.method(console, "error", () => {});
  authOptions.logger!.error!("JWT_SESSION_ERROR", new SessionRefused("inactive") as never);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[0], "[auth] session refused: inactive");
  authOptions.logger!.error!("JWT_SESSION_ERROR", new SessionRefused("unreadable") as never);
  authOptions.logger!.error!("SIGNIN_OAUTH_ERROR", new Error("other") as never);
  assert.equal(error.mock.callCount(), 2);
});

test("a deactivated front desk is signed out on their next request", async () => {
  const { token } = await request(await signIn("desk"));
  setUser("desk", { isActive: false });
  await assert.rejects(request(token), refused("inactive"));
  // And a deleted login.
  db.tables.user.splice(db.tables.user.findIndex((u) => u.id === "desk"), 1);
  await assert.rejects(request(token), refused("gone"));
});

test("every role is re-checked: deactivated billing, call center, implementor, provider and super admin are all signed out", async () => {
  db.tables.user.push(
    { id: "bill", email: "bill@x.test", role: "BILLING_DEPT", clinicId: null, isActive: true, name: null, lastClinicId: null },
    { id: "caller", email: "caller@x.test", role: "CALL_AGENT", clinicId: null, isActive: true, name: null, lastClinicId: null },
    { id: "imp", email: "imp@x.test", role: "IMPLEMENTOR", clinicId: null, isActive: true, name: null, lastClinicId: null },
  );
  for (const id of ["bill", "caller", "imp", "doc", "root"]) {
    const { token, session } = await request(await signIn(id));
    assert.ok(session.user.id, id);
    setUser(id, { isActive: false });
    await assert.rejects(request(token), refused("inactive"), id);
  }
});

test("a removed front desk membership ends on the next request; a removed home role does too", async () => {
  db.tables.clinicMembership.push({ userId: "desk", clinicId: "clinic-b", role: "FRONT_DESK", createdById: "root" });
  let { token, session } = await request(await signIn("desk"), { clinicId: "clinic-b" });
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.originalRole, "FRONT_DESK");
  db.tables.clinicMembership.splice(db.tables.clinicMembership.findIndex((m) => m.userId === "desk"), 1);
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-a", "back home");

  // Their role is whatever the user row says now, for any role: made billing, they lose the clinic.
  setUser("desk", { role: "BILLING_DEPT", clinicId: null });
  ({ session } = await request(token));
  assert.equal(session.user.originalRole, "BILLING_DEPT");
  assert.equal(session.user.effectiveClinicId, null);
});

test("super admins are unaffected: sign-in, impersonation and other people's deactivation leave them working", async () => {
  let { token, session } = await request(await signIn("root"));
  assert.equal(session.user.originalRole, "SUPER_ADMIN");
  ({ token, session } = await request(token, { impersonatingClinicId: "clinic-a" }));
  assert.equal(session.user.effectiveClinicId, "clinic-a");
  assert.equal(session.user.impersonating, true);
  setUser("boss", { isActive: false });
  setUser("desk", { isActive: false });
  ({ token, session } = await request(token));
  assert.equal(session.user.effectiveClinicId, "clinic-a", "still impersonating");
  assert.equal(session.user.originalRole, "SUPER_ADMIN");
  as(session);
  assert.ok(!("error" in (await requireClinicAdminApi())));

  // A super admin who is no longer one stops impersonating at once.
  setUser("root", { role: "BILLING_DEPT" });
  ({ session } = await request(token));
  assert.equal(session.user.originalRole, "BILLING_DEPT");
  assert.equal(session.user.impersonating, false);
  assert.equal(session.user.effectiveClinicId, null);
});

test("the front desk can also work at another clinic, with a role there, and switch to it", async () => {
  const admin = { user: { id: "root", originalRole: "SUPER_ADMIN" } } as unknown as Session;
  as(admin);
  const put = (userId: string, body: unknown) =>
    setClinics(new NextRequest("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id: userId }) });
  // A provider made front desk at home, and front desk at Beta too.
  let res = await put("doc", { homeClinicId: "clinic-a", homeRole: "FRONT_DESK", clinics: [{ clinicId: "clinic-b", role: "FRONT_DESK" }] });
  assert.equal(res?.status, 200);
  assert.equal(db.rows("user", { id: "doc" })[0].role, "FRONT_DESK");
  assert.deepEqual(meta(audits("clinic_membership.role_set")[0]), { from: "PROVIDER", to: "FRONT_DESK", home: true });
  assert.deepEqual(meta(audits("clinic_membership.add")[0]), { role: "FRONT_DESK" });
  // The front desk (home) gets "Also works at" too.
  res = await put("desk", { homeClinicId: "clinic-a", homeRole: "FRONT_DESK", clinics: [{ clinicId: "clinic-b", role: "CLINIC_ADMIN" }] });
  assert.equal(res?.status, 200);

  // The switcher lists both (the in-memory database doesn't join, so hand it the joined row).
  const joined = mock.method(prisma.user, "findUnique", async () => ({
    role: "FRONT_DESK",
    clinic: { id: "clinic-a", name: "Alpha" },
    clinicMemberships: [{ role: "CLINIC_ADMIN", clinic: { id: "clinic-b", name: "Beta" } }],
  }));
  assert.deepEqual((await userClinics("desk")).map((c) => [c.id, c.role, c.home]), [["clinic-a", "FRONT_DESK", true], ["clinic-b", "CLINIC_ADMIN", false]]);
  joined.mock.restore();
  let { token, session } = await request(await signIn("desk"));
  ({ token, session } = await request(token, { clinicId: "clinic-b" }));
  assert.equal(session.user.effectiveClinicId, "clinic-b");
  assert.equal(session.user.originalRole, "CLINIC_ADMIN", "the role at Beta");
  ({ session } = await request(token, { clinicId: "clinic-a" }));
  assert.equal(session.user.originalRole, "FRONT_DESK", "back home: front desk again");

  assert.deepEqual(staffAtClinicWhere("clinic-a", ["CLINIC_ADMIN", "FRONT_DESK"]), {
    OR: [
      { clinicId: "clinic-a", role: { in: ["CLINIC_ADMIN", "FRONT_DESK"] } },
      { clinicMemberships: { some: { clinicId: "clinic-a", role: { in: ["CLINIC_ADMIN", "FRONT_DESK"] } } } },
    ],
  });
});

test("super admins create a front desk login at a clinic (a clinic is required)", async () => {
  as({ user: { id: "root", originalRole: "SUPER_ADMIN" } } as unknown as Session);
  const post = (body: unknown) => createUser(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }));
  const base = { name: "New Desk", email: "new-desk@alpha.test", password: "longenough1", role: "FRONT_DESK" };
  assert.equal((await post(base))?.status, 400, "no clinic");
  const res = await post({ ...base, clinicId: "clinic-a" });
  assert.equal(res?.status, 201);
  const u = db.rows("user", { email: "new-desk@alpha.test" })[0];
  assert.equal(u.role, "FRONT_DESK");
  assert.equal(u.clinicId, "clinic-a");
  assert.equal(meta(audits("user.create")[0]).role, "FRONT_DESK");
});

// ── Clinic → Team ───────────────────────────────────────────────────────────

const json = (method: string, body: unknown) => new Request("http://localhost/x", { method, body: JSON.stringify(body) });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });

test("a clinic admin adds a front desk member; the list shows each member's role", async () => {
  as((await request(await signIn("boss"))).session);
  const res = await addTeamMember(json("POST", { name: "Fran Desk", email: "fran@alpha.test", password: "longenough1", role: "FRONT_DESK" }));
  assert.equal(res?.status, 201);
  const fran = db.rows("user", { email: "fran@alpha.test" })[0];
  assert.equal(fran.role, "FRONT_DESK");
  assert.equal(fran.clinicId, "clinic-a");
  const [added] = audits("team.member.add");
  assert.equal(meta(added).role, "FRONT_DESK");
  assert.equal(added.clinicId, "clinic-a");

  // Role left out: a clinic admin, as before.
  await addTeamMember(json("POST", { name: "Al Admin", email: "al@alpha.test", password: "longenough1" }));
  assert.equal(db.rows("user", { email: "al@alpha.test" })[0].role, "CLINIC_ADMIN");
  // Nobody can be added as a provider, billing or super admin here.
  for (const role of ["PROVIDER", "SUPER_ADMIN", "BILLING_DEPT"]) {
    assert.equal((await addTeamMember(json("POST", { name: "X", email: `${role}@alpha.test`, password: "longenough1", role })))?.status, 400, role);
  }

  // The list asks for clinic admins and the front desk, home or membership (the
  // in-memory database can't follow the membership relation, so answer by hand).
  const find = mock.method(prisma.user, "findMany", async () => [
    ...db.rows("user", { clinicId: "clinic-a", role: { in: ["CLINIC_ADMIN", "FRONT_DESK"] } }).map((u) => ({ ...u, clinicMemberships: [] })),
    // Works here as front desk, home elsewhere.
    { id: "visitor", email: "visitor@beta.test", role: "CLINIC_ADMIN", clinicId: "clinic-b", clinicMemberships: [{ clinicId: "clinic-a", role: "FRONT_DESK" }] },
  ]);
  const { members } = (await (await listTeam())!.json()) as { members: { email: string; role: string }[] };
  assert.deepEqual((find.mock.calls[0].arguments[0] as { where: unknown }).where, staffAtClinicWhere("clinic-a", ["CLINIC_ADMIN", "FRONT_DESK"]));
  assert.deepEqual(
    members.map((m) => `${m.email}:${m.role}`).sort(),
    [
      "al@alpha.test:CLINIC_ADMIN",
      "boss@alpha.test:CLINIC_ADMIN",
      "desk@alpha.test:FRONT_DESK",
      "fran@alpha.test:FRONT_DESK",
      "ops@alpha.test:CLINIC_ADMIN",
      "visitor@beta.test:FRONT_DESK",
    ],
  );
});

test("changing a member's role is audited with from → to; nobody changes their own", async () => {
  as((await request(await signIn("boss"))).session);
  let res = await editTeamMember(json("PATCH", { role: "FRONT_DESK" }), idCtx("ops"));
  assert.equal(res?.status, 200);
  assert.equal(db.rows("user", { id: "ops" })[0].role, "FRONT_DESK");
  const [set] = audits("team.member.role_set");
  assert.deepEqual(meta(set), { from: "CLINIC_ADMIN", to: "FRONT_DESK" });
  assert.equal(set.actorId, "boss");
  assert.equal(set.clinicId, "clinic-a");

  res = await editTeamMember(json("PATCH", { role: "CLINIC_ADMIN" }), idCtx("desk"));
  assert.equal(res?.status, 200);
  assert.deepEqual(meta(audits("team.member.role_set")[1]), { from: "FRONT_DESK", to: "CLINIC_ADMIN" });

  // The same role again isn't a change.
  await editTeamMember(json("PATCH", { role: "CLINIC_ADMIN" }), idCtx("desk"));
  assert.equal(audits("team.member.role_set").length, 2);

  res = await editTeamMember(json("PATCH", { role: "FRONT_DESK" }), idCtx("boss"));
  assert.equal(res?.status, 400);
  assert.equal(db.rows("user", { id: "boss" })[0].role, "CLINIC_ADMIN");
  // A provider isn't on the team, so isn't editable here.
  assert.equal((await editTeamMember(json("PATCH", { role: "CLINIC_ADMIN" }), idCtx("doc")))?.status, 404);
  assert.equal(db.rows("user", { id: "doc" })[0].role, "PROVIDER");
});

test("a clinic admin can remove a front desk member; the front desk can't touch the team", async () => {
  as((await request(await signIn("boss"))).session);
  assert.equal((await removeTeamMember(json("DELETE", {}), idCtx("desk")))?.status, 200);
  assert.equal(db.rows("user", { id: "desk" })[0].isActive, false);
  assert.equal(meta(audits("team.member.remove")[0]).role, "FRONT_DESK");

  db.tables.user.find((u) => u.id === "desk")!.isActive = true;
  as((await request(await signIn("desk"))).session);
  assert.equal((await listTeam())?.status, 403);
  assert.equal((await addTeamMember(json("POST", { name: "Me", email: "me2@alpha.test", password: "longenough1", role: "CLINIC_ADMIN" })))?.status, 403);
  assert.equal((await editTeamMember(json("PATCH", { role: "CLINIC_ADMIN" }), idCtx("desk")))?.status, 403);
  assert.equal((await removeTeamMember(json("DELETE", {}), idCtx("boss")))?.status, 403);
  assert.equal(db.rows("user", { id: "desk" })[0].role, "FRONT_DESK");
});
