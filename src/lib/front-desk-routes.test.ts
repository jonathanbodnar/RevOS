import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { memoryDb, type MemoryDb } from "./test-helpers/memory-db";
import { payments } from "./payments";
import { requireClinicAdminApi, requireClinicApi } from "./api-guard";
import { requireClinicAdminContext, requireClinicContext } from "./session";

// The front desk (FRONT_DESK) at their clinic: the route-access matrix.
// Every handler under src/app/api/clinic is found on disk and called with a
// front desk session; each must refuse them with 403 before touching the
// database, except the eight on FRONT_DESK_ALLOWED that take a payment. The
// 403 sweep reads the tree, so a route added later is in it automatically:
// if it lets the front desk through without being on the list, the sweep
// fails. Clinic admins, providers and impersonating super admins are swept
// the same way and must get exactly the outcomes they had before the front
// desk existed. The real handlers and guards run; the session and the
// database are mocked.

const nextAuth = createRequire(import.meta.url)("next-auth/next");
// tsx compiles JSX to React.createElement; some components build JSX when
// their module loads, so pages are imported with React in scope.
Reflect.set(globalThis, "React", createRequire(import.meta.url)("react"));
const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, "..", "app");

/** What the front desk may do: take a payment, and nothing else. */
const FRONT_DESK_ALLOWED = [
  "POST customers/[id]/intention", // the card form (Fortis tokenization)
  "POST customers/[id]/payment-methods", // save the card
  "POST customers/[id]/charges", // one-time charge (today only)
  "POST customers/[id]/holds", // place a hold
  "POST customers/[id]/holds/[holdId]/capture",
  "POST customers/[id]/holds/[holdId]/void",
  "POST customers/[id]/save-card-link", // send the patient the save-card link
  "DELETE customers/[id]/save-card-link", // "Regenerate": turn the old link off
];

/** Bodies that pass validation, so an allowed call gets as far as the patient lookup. */
const VALID_BODY: Record<string, unknown> = {
  "POST customers/[id]/payment-methods": { tokenizeId: "31efa3732483237895c9a2aa" },
  "POST customers/[id]/charges": { paymentMethodId: "pm-1", amount: "25.00" },
  "POST customers/[id]/holds": { paymentMethodId: "pm-1", amount: "25.00" },
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response | undefined>;
type Route = { key: string; dir: string; method: string; handler: Handler; params: Record<string, string> };

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? routeFiles(path.join(dir, e.name)) : e.name === "route.ts" ? [path.join(dir, e.name)] : [],
  );
}

/** Every exported handler under src/app/api/<area>, keyed "METHOD sub/path". */
async function handlersUnder(area: string): Promise<Route[]> {
  const root = path.join(APP, "api", area);
  const out: Route[] = [];
  for (const file of routeFiles(root).sort()) {
    const dir = path.relative(root, path.dirname(file)).split(path.sep).join("/");
    const mod = (await import(file)) as Record<string, unknown>;
    // Path params as the router would pass them: [id] → "x-id".
    const params = Object.fromEntries(
      dir
        .split("/")
        .map((s) => /^\[(.+)\]$/.exec(s)?.[1])
        .filter((s): s is string => !!s)
        .map((name) => [name, `x-${name}`]),
    );
    for (const method of METHODS) {
      if (typeof mod[method] === "function") {
        out.push({ key: `${method} ${dir}`, dir, method, handler: mod[method] as Handler, params });
      }
    }
  }
  return out;
}

function call(r: Route, body?: unknown): Promise<Response | undefined> {
  const url = `http://localhost/api/test?p=mtd`;
  const req =
    r.method === "GET"
      ? new NextRequest(url, { method: "GET" })
      : new NextRequest(url, { method: r.method, body: JSON.stringify(body ?? VALID_BODY[r.key] ?? {}) });
  return r.handler(req, { params: Promise.resolve(r.params) });
}

/** A session at clinic-1 with this role there. */
const as = (originalRole: string, effectiveClinicId: string | null = "clinic-1") => {
  const session = {
    user: { id: `u-${originalRole}`, email: "x@clinic.test", originalRole, role: originalRole, homeRole: originalRole, effectiveClinicId, clinicId: effectiveClinicId, impersonating: false },
    expires: "",
  };
  mock.method(nextAuth, "getServerSession", async () => session);
  return session;
};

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

test("every clinic route is classified: the allow-list names only routes that exist", async () => {
  const keys = new Set((await handlersUnder("clinic")).map((r) => r.key));
  for (const k of FRONT_DESK_ALLOWED) assert.ok(keys.has(k), `allow-list names a missing route: ${k}`);
  // Sanity: the sweep below really covers the whole tree (42 files, 49 handlers today).
  assert.ok(keys.size >= 49, `only ${keys.size} handlers found`);
});

test("the front desk gets 403 on every clinic route except the eight payment ones, before any database call", async () => {
  as("FRONT_DESK");
  const routes = await handlersUnder("clinic");
  const denied = routes.filter((r) => !FRONT_DESK_ALLOWED.includes(r.key));
  assert.equal(denied.length, routes.length - FRONT_DESK_ALLOWED.length);
  for (const r of denied) {
    // isolatePrisma makes any query throw, so reaching the database fails the test.
    const res = await call(r);
    assert.equal(res?.status, 403, r.key);
  }
  assert.equal(audit.length, 0, "a refusal writes nothing");
});

test("on the eight payment routes the front desk gets past the guard, exactly like a clinic admin", async () => {
  const routes = (await handlersUnder("clinic")).filter((r) => FRONT_DESK_ALLOWED.includes(r.key));
  assert.equal(routes.length, FRONT_DESK_ALLOWED.length);
  for (const role of ["FRONT_DESK", "CLINIC_ADMIN"]) {
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
    as(role);
    // No such patient or hold at this clinic: a 404 means the guard let them in.
    const lookups = mock.method(prisma.customer, "findFirst", async () => null);
    mock.method(prisma.charge, "findFirst", async () => null);
    for (const r of routes) {
      const res = await call(r);
      assert.equal(res?.status, 404, `${role} ${r.key}`);
    }
    // And the patient is looked up at their own clinic, all patients there (not just assigned ones).
    for (const c of lookups.mock.calls) {
      const where = (c.arguments[0] as { where: Record<string, unknown> }).where;
      assert.equal(where.clinicId, "clinic-1");
      assert.equal(where.providerAssignments, undefined);
    }
  }
});

// What each existing role got on main, before the front desk: refused (403)
// on these, past the guard everywhere else.
/** requireSuperAdminClinicApi: refunds, edits / deletes / merges, card removal, care credits, outside payments, plan changes. */
const SUPER_ADMIN_ONLY = [
  "POST charges/[id]/refund",
  "POST customers/[id]/care-credits",
  "DELETE customers/[id]/care-credits/[ccId]",
  "POST customers/[id]/merge",
  "POST customers/[id]/outside-payments",
  "DELETE customers/[id]/outside-payments/[opId]",
  "POST customers/[id]/payment-methods/[pmId]/reassign",
  "DELETE customers/[id]/payment-methods/[pmId]",
  "GET customers/[id]",
  "PATCH customers/[id]",
  "DELETE customers/[id]",
  "GET schedules/[id]",
  "POST schedules/[id]/cancel",
  "POST schedules/[id]/reschedule",
  "POST subscriptions/[id]/cancel",
  "POST subscriptions/[id]/reschedule",
];
/** Clinic-wide admin work, and billing actions providers never had. */
const NOT_FOR_PROVIDERS = [
  "POST api-keys",
  "DELETE api-keys/[id]",
  "POST bookings/[id]/done",
  "GET earnings/csv",
  "POST payment-links",
  "DELETE payment-links/[id]",
  "PATCH settings",
  "POST settings/logo",
  "DELETE settings/logo",
  "POST subscriptions/[id]/swap-card",
  "GET team",
  "POST team",
  "PATCH team/[id]",
  "DELETE team/[id]",
  "PUT customers/[id]/providers",
  "PATCH kpi-flags/[id]",
  "POST customers/[id]/charges",
  "POST customers/[id]/holds",
  "POST customers/[id]/holds/[holdId]/capture",
  "POST customers/[id]/holds/[holdId]/void",
  "POST customers/[id]/subscriptions",
];

/** "refused" (401/403), or "past" the guard (any other answer, or it reached the database). */
async function guardOutcome(r: Route): Promise<"refused" | "past"> {
  try {
    const res = await call(r);
    return res && (res.status === 401 || res.status === 403) ? "refused" : "past";
  } catch (e) {
    if (/Unexpected database call/.test((e as Error).message)) return "past";
    throw e;
  }
}

/**
 * isolatePrisma's stubs throw the moment they're called; real Prisma calls
 * return a promise that rejects. Routes that get past their guard run
 * `Promise.all([helper(), prisma.x.findMany()])`, where a stub's synchronous
 * throw would orphan the helper's rejection. Make the stubs reject instead.
 */
function rejectingStubs() {
  for (const model of Object.values(Prisma.ModelName)) {
    const delegate = Reflect.get(prisma, model[0].toLowerCase() + model.slice(1)) as Record<string, unknown>;
    for (const [op, fn] of Object.entries(delegate)) {
      if (typeof fn === "function") delegate[op] = async (...args: unknown[]) => (fn as (...a: unknown[]) => unknown)(...args);
    }
  }
}

test("clinic admins, providers (on an assigned patient) and impersonating super admins get exactly what they had on main", async () => {
  rejectingStubs();
  const routes = await handlersUnder("clinic");
  for (const k of [...SUPER_ADMIN_ONLY, ...NOT_FOR_PROVIDERS]) assert.ok(routes.some((r) => r.key === k), `missing ${k}`);
  const cases: { label: string; user: Record<string, unknown>; refused: string[] }[] = [
    { label: "CLINIC_ADMIN", user: { originalRole: "CLINIC_ADMIN" }, refused: SUPER_ADMIN_ONLY },
    { label: "PROVIDER", user: { originalRole: "PROVIDER" }, refused: [...SUPER_ADMIN_ONLY, ...NOT_FOR_PROVIDERS] },
    { label: "SUPER_ADMIN impersonating", user: { originalRole: "SUPER_ADMIN", impersonating: true, clinicId: null, homeRole: "SUPER_ADMIN" }, refused: [] },
  ];
  for (const c of cases) {
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
    mock.method(console, "error", () => {});
    const id = `u-${c.label}`;
    mock.method(nextAuth, "getServerSession", async () => ({
      user: { id, email: "x@clinic.test", role: c.user.originalRole, homeRole: c.user.originalRole, effectiveClinicId: "clinic-1", clinicId: "clinic-1", impersonating: false, ...c.user },
      expires: "",
    }));
    // The patient on every route is one this provider is assigned to.
    const lookups = mock.method(prisma.customer, "findFirst", async () => ({ id: "x-id", clinicId: "clinic-1" }));
    const got: string[] = [];
    for (const r of routes) if ((await guardOutcome(r)) === "refused") got.push(r.key);
    assert.deepEqual(got.sort(), [...c.refused].sort(), c.label);
    if (c.label === "PROVIDER") {
      // Their patient lookups stay limited to their assignments, as before.
      const scoped = lookups.mock.calls.map((x) => (x.arguments[0] as { where: Record<string, unknown> }).where).filter((w) => "providerAssignments" in w);
      assert.ok(scoped.length > 0);
      assert.ok(scoped.every((w) => JSON.stringify(w.providerAssignments) === JSON.stringify({ some: { providerId: id } })));
    }
  }
});

test("a login that doesn't work in clinics is refused on every clinic route, even with a clinic on it", async () => {
  // Billing, the call center and implementors have no clinic; if one is ever
  // stamped on their login, the clinic workspace still isn't theirs.
  for (const role of ["BILLING_DEPT", "CALL_AGENT", "IMPLEMENTOR", "SOMETHING_NEW"]) {
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
    as(role);
    for (const r of await handlersUnder("clinic")) {
      assert.equal((await call(r))?.status, 403, `${role} ${r.key}`);
    }
  }
});

test("the front desk is refused in admin, the call center, flash, the schedule, the assistant and training", async () => {
  as("FRONT_DESK");
  // Calendar links read the login to decide.
  mock.method(prisma.user, "findUnique", async () => ({ id: "u-FRONT_DESK", role: "FRONT_DESK", clinicId: "clinic-1", isActive: true }));
  let n = 0;
  for (const area of ["admin", "call-center", "flash", "schedule"]) {
    for (const r of await handlersUnder(area)) {
      // Taps from the schedule pages; any signed-in person may send them.
      if (r.key === "POST events" && area === "schedule") continue;
      // Calendar links check the body's shape before the login.
      const status = (await call(r, r.dir === "feeds" ? { kind: "user" } : undefined))?.status;
      assert.ok(status === 403 || status === 404, `${area} ${r.key} → ${status}`);
      n++;
    }
  }
  assert.ok(n > 100, `only ${n} handlers swept`);
  const { POST: chat } = await import("../app/api/chat/route");
  const { POST: progress } = await import("../app/api/learning/progress/route");
  const post = (body: unknown) => new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await chat(post({ question: "how many active patients", mode: "data" })))?.status, 403);
  assert.equal((await progress(post({ moduleId: "m1", status: "completed" })))?.status, 403);
  // Telemetry still works for them.
  const { POST: events } = await import("../app/api/events/route");
  assert.equal((await events(post({ action: "ui.add_card.open", target: "cust-1" })))?.status, 204);
  assert.equal(audit.at(-1)?.actorRole, "FRONT_DESK");
});

// ── Pages ───────────────────────────────────────────────────────────────────

function pageFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? pageFiles(path.join(dir, e.name)) : e.name === "page.tsx" || e.name === "layout.tsx" ? [path.join(dir, e.name)] : [],
  );
}

/** Where a server component sends this session, "db" if it got past its guard, or null. */
async function outcome(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2];
    if (digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;404")) return "404";
    if (/Unexpected database call/.test((e as Error).message)) return "db";
    throw e;
  }
}

test("every /admin, /call-center and /flash page turns the front desk away before touching the database", async () => {
  as("FRONT_DESK");
  // Next renders a page alongside its layout, so a page that leaves the check
  // to its layout still runs its queries (and logs a view) for anyone.
  let n = 0;
  for (const area of ["admin", "call-center", "flash"]) {
    const root = path.join(APP, area);
    for (const file of pageFiles(root).sort()) {
      const rel = `${area}/${path.relative(root, file).split(path.sep).join("/")}`;
      const mod = (await import(file).catch((e: Error) => assert.fail(`${rel}: import failed: ${e.message}`))) as {
        default: (props: unknown) => Promise<unknown>;
      };
      const props = { params: Promise.resolve({ id: "x-id", clinicId: "x-clinic" }), searchParams: Promise.resolve({}), children: null };
      // null: it rendered, i.e. got past any guard.
      const got = await outcome(() => mod.default(props));
      assert.ok(got !== null && got !== "db", `${rel}: ${got}`);
      n++;
    }
  }
  assert.ok(n > 30, `only ${n} pages swept`);
});

const FRONT_DESK_PAGES = ["layout.tsx", "customers/page.tsx", "customers/[id]/page.tsx"];

test("every /clinic page but the patient list and patient page sends the front desk to the patient list", async () => {
  as("FRONT_DESK");
  const root = path.join(APP, "clinic");
  const files = pageFiles(root).sort();
  assert.ok(files.length >= 20, `only ${files.length} pages found`);
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const mod = (await import(file)) as { default: (props: unknown) => Promise<unknown> };
    const props = {
      params: Promise.resolve({ id: "x-id" }),
      searchParams: Promise.resolve({}),
      children: null,
    };
    const got = await outcome(() => mod.default(props));
    if (FRONT_DESK_PAGES.includes(rel)) assert.equal(got, "db", `${rel}: the front desk gets in`);
    else assert.equal(got, "/clinic/customers", `${rel}: the front desk is sent to the patient list`);
  }
});

test("page and route guards: allow-lists by role", async () => {
  const cases: [string, { context: string | null; frontDeskPage: string | null; adminPage: string | null; api: number | null; adminApi: number | null }][] = [
    ["CLINIC_ADMIN", { context: null, frontDeskPage: null, adminPage: null, api: null, adminApi: null }],
    ["SUPER_ADMIN", { context: null, frontDeskPage: null, adminPage: null, api: null, adminApi: null }],
    ["PROVIDER", { context: null, frontDeskPage: null, adminPage: "/clinic", api: null, adminApi: 403 }],
    ["FRONT_DESK", { context: "/clinic/customers", frontDeskPage: null, adminPage: "/clinic/customers", api: 403, adminApi: 403 }],
    ["BILLING_DEPT", { context: "/admin", frontDeskPage: "/admin", adminPage: "/admin", api: 403, adminApi: 403 }],
    ["CALL_AGENT", { context: "/call-center", frontDeskPage: "/call-center", adminPage: "/call-center", api: 403, adminApi: 403 }],
  ];
  for (const [role, want] of cases) {
    mock.restoreAll();
    as(role);
    assert.equal(await outcome(() => requireClinicContext()), want.context, `${role} requireClinicContext`);
    assert.equal(await outcome(() => requireClinicContext({ allowFrontDesk: true })), want.frontDeskPage, `${role} allowFrontDesk page`);
    assert.equal(await outcome(() => requireClinicAdminContext()), want.adminPage, `${role} requireClinicAdminContext`);
    const api = await requireClinicApi();
    assert.equal("error" in api ? api.error?.status : null, want.api, `${role} requireClinicApi`);
    const opted = await requireClinicApi({ allowFrontDesk: true });
    assert.equal("error" in opted ? opted.error?.status : null, want.api === 403 && role === "FRONT_DESK" ? null : want.api, `${role} allowFrontDesk api`);
    const admin = await requireClinicAdminApi();
    assert.equal("error" in admin ? admin.error?.status : null, want.adminApi, `${role} requireClinicAdminApi`);
  }
});

// ── What the front desk can do, end to end in memory ────────────────────────

let db: MemoryDb;
function seedPatient() {
  db = memoryDb(["customer", "paymentMethod", "charge", "checkoutSession", "paymentSchedule", "auditLog"], {
    seed: {
      customer: [
        { id: "pat-1", clinicId: "clinic-1", firstName: "Ann" },
        { id: "pat-other", clinicId: "clinic-2", firstName: "Bo" },
      ],
      paymentMethod: [
        { id: "pm-1", customerId: "pat-1", fortisAccountVaultId: "31efa3732483237895c9a2aa", sourceType: "cc", lastDigits: "4242", expMonth: "04", expYear: "2029", isDefault: true },
      ],
    },
  });
}
const post = (body: unknown = {}) => new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) });
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never;
const audits = (action: string) => db.rows("auditLog", { action });

test("the front desk adds a card, charges it, and holds / captures / voids, all audited under their role", async () => {
  seedPatient();
  as("FRONT_DESK");
  mock.method(console, "error", () => {});
  mock.method(console, "info", () => {});
  const { POST: addCard } = await import("../app/api/clinic/customers/[id]/payment-methods/route");
  const { POST: cardForm } = await import("../app/api/clinic/customers/[id]/intention/route");
  const { POST: charge } = await import("../app/api/clinic/customers/[id]/charges/route");
  const { POST: hold } = await import("../app/api/clinic/customers/[id]/holds/route");
  const { POST: capture } = await import("../app/api/clinic/customers/[id]/holds/[holdId]/capture/route");
  const { POST: voidHold } = await import("../app/api/clinic/customers/[id]/holds/[holdId]/void/route");
  const { POST: link, DELETE: rotate } = await import("../app/api/clinic/customers/[id]/save-card-link/route");

  // The card form and the save.
  mock.method(payments, "cardFormToken", async () => "client-token");
  assert.equal((await cardForm(post(), ctx({ id: "pat-1" })))?.status, 200);
  mock.method(payments, "vaultedCard", async () => ({
    accountVaultId: "31efa3732483237895c9a2bb", sourceType: "cc", lastDigits: "1111", expMonth: "05", expYear: "2030", nameHolder: "Ann", contactEmail: null, active: true,
  }));
  assert.equal((await addCard(post({ tokenizeId: "31efa3732483237895c9a2bb" }), ctx({ id: "pat-1" })))?.status, 201);
  assert.equal(db.rows("paymentMethod", { customerId: "pat-1" }).length, 2);

  // A one-time charge, today.
  mock.method(payments, "charge", async (o: { amount: number }) => ({ data: { id: "fortis-sale-1", amount: o.amount, status: "paid", paymentMethod: "cc" }, reference: "r1" }));
  const charged = await charge(post({ paymentMethodId: "pm-1", amount: "100.00" }), ctx({ id: "pat-1" }));
  assert.equal(charged?.status, 201);
  assert.equal(db.rows("charge", { fortisTransactionId: "fortis-sale-1" }).length, 1);

  // Hold → capture, and hold → void.
  let n = 0;
  mock.method(payments, "authHold", async (o: { amount: number }) => ({ data: { id: `fortis-auth-${++n}`, amount: o.amount, status: "authorized", paymentMethod: "cc" } }));
  mock.method(payments, "capture", async () => ({ data: { id: "x", amount: 2500, status: "paid", paymentMethod: "cc" } }));
  mock.method(payments, "void", async () => undefined);
  const h1 = (await (await hold(post({ paymentMethodId: "pm-1", amount: "25.00" }), ctx({ id: "pat-1" })))!.json()) as { id: string };
  const h2 = (await (await hold(post({ paymentMethodId: "pm-1", amount: "30.00" }), ctx({ id: "pat-1" })))!.json()) as { id: string };
  assert.equal((await capture(post({}), ctx({ id: "pat-1", holdId: h1.id })))?.status, 200);
  assert.equal((await voidHold(post(), ctx({ id: "pat-1", holdId: h2.id })))?.status, 200);
  assert.equal(db.rows("charge", { id: h1.id })[0].status, "paid");
  assert.equal(db.rows("charge", { id: h2.id })[0].status, "voided");

  // The save-card link, and regenerating it.
  const made = (await (await link(post(), ctx({ id: "pat-1" })))!.json()) as { url: string };
  assert.match(made.url, /\/pay\/save-card\//);
  assert.equal((await rotate(post(), ctx({ id: "pat-1" })))?.status, 200);

  for (const action of ["payment_method.create", "charge.create", "hold.place", "hold.capture", "hold.void", "save_card_link.create", "save_card_link.rotate"]) {
    const rows = audits(action);
    assert.ok(rows.length >= 1, action);
    assert.ok(rows.every((r) => r.actorRole === "FRONT_DESK" && r.clinicId === "clinic-1"), action);
  }

  // Another clinic's patient doesn't exist for them.
  assert.equal((await charge(post({ paymentMethodId: "pm-1", amount: "1.00" }), ctx({ id: "pat-other" })))?.status, 404);
});

test("a card the front desk adds never moves the default, even if the request asks (setDefault: true)", async () => {
  seedPatient();
  const { POST: addCard } = await import("../app/api/clinic/customers/[id]/payment-methods/route");
  const card = (vault: string, last: string) =>
    mock.method(payments, "vaultedCard", async () => ({ accountVaultId: vault, sourceType: "cc", lastDigits: last, expMonth: "05", expYear: "2030", nameHolder: "Ann", contactEmail: null, active: true }));
  const defaults = () => db.rows("paymentMethod", { customerId: "pat-1", isDefault: true }).map((m) => m.lastDigits);

  as("FRONT_DESK");
  card("31efa3732483237895c9a2cc", "2222");
  assert.equal((await addCard(post({ tokenizeId: "31efa3732483237895c9a2cc", setDefault: true }), ctx({ id: "pat-1" })))?.status, 201);
  assert.deepEqual(defaults(), ["4242"], "the existing default stays");
  // The card it adds can still be charged and held; it just isn't the default.
  assert.equal(db.rows("paymentMethod", { lastDigits: "2222" })[0].isDefault, false);

  // Their first card on a patient with none becomes the default, as for anyone.
  db.tables.customer.push({ id: "pat-new", clinicId: "clinic-1", firstName: "Nia", isActive: true });
  card("31efa3732483237895c9a2dd", "3333");
  assert.equal((await addCard(post({ tokenizeId: "31efa3732483237895c9a2dd", setDefault: false }), ctx({ id: "pat-new" })))?.status, 201);
  assert.equal(db.rows("paymentMethod", { customerId: "pat-new" })[0].isDefault, true);

  // A clinic admin's setDefault still counts.
  mock.restoreAll();
  as("CLINIC_ADMIN");
  card("31efa3732483237895c9a2ee", "4444");
  assert.equal((await addCard(post({ tokenizeId: "31efa3732483237895c9a2ee", setDefault: true }), ctx({ id: "pat-1" })))?.status, 201);
  assert.deepEqual(defaults(), ["4444"]);
});

test("the front desk can't schedule a charge for later (that's a payment plan); a clinic admin still can", async () => {
  seedPatient();
  const { POST: charge } = await import("../app/api/clinic/customers/[id]/charges/route");
  const later = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  as("FRONT_DESK");
  const refused = await charge(post({ paymentMethodId: "pm-1", amount: "100.00", scheduledDate: later }), ctx({ id: "pat-1" }));
  assert.equal(refused?.status, 403);
  assert.match(((await refused!.json()) as { error: string }).error, /can't schedule/);
  assert.equal(db.rows("paymentSchedule").length, 0);

  as("CLINIC_ADMIN");
  const scheduled = await charge(post({ paymentMethodId: "pm-1", amount: "100.00", scheduledDate: later }), ctx({ id: "pat-1" }));
  assert.equal(scheduled?.status, 201);
  assert.equal(db.rows("paymentSchedule").length, 1);
});

test("refunds, plans, card removal, set-default, notes and payment links stay closed to the front desk", async () => {
  seedPatient();
  as("FRONT_DESK");
  const req = (body: unknown = {}) => new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify(body) });
  const { POST: refund } = await import("../app/api/clinic/charges/[id]/refund/route");
  const { POST: subscribe } = await import("../app/api/clinic/customers/[id]/subscriptions/route");
  const { PATCH: setDefault, DELETE: removeCard } = await import("../app/api/clinic/customers/[id]/payment-methods/[pmId]/route");
  const { POST: note } = await import("../app/api/clinic/customers/[id]/notes/route");
  const { POST: payLink } = await import("../app/api/clinic/customers/[id]/invoices/route");
  const { POST: newPatient } = await import("../app/api/clinic/customers/route");
  const { DELETE: deletePatient } = await import("../app/api/clinic/customers/[id]/route");
  const { POST: merge } = await import("../app/api/clinic/customers/[id]/merge/route");
  const checks: [string, Response | undefined][] = [
    ["refund", await refund(req({ amount: "1.00" }), ctx({ id: "charge-1" }))],
    ["subscription", await subscribe(req({ paymentMethodId: "pm-1", amount: "260.14", frequency: "monthly" }), ctx({ id: "pat-1" }))],
    ["set default", await setDefault(req(), ctx({ id: "pat-1", pmId: "pm-1" }))],
    ["remove card", await removeCard(req(), ctx({ id: "pat-1", pmId: "pm-1" }))],
    ["note", await note(req({ body: "hello" }), ctx({ id: "pat-1" }))],
    ["payment link", await payLink(req({ amount: "50.00" }), ctx({ id: "pat-1" }))],
    ["new patient", await newPatient(req({ firstName: "New" }))],
    ["delete patient", await deletePatient(req(), ctx({ id: "pat-1" }))],
    ["merge", await merge(req({ otherId: "pat-2" }), ctx({ id: "pat-1" }))],
  ];
  for (const [name, res] of checks) assert.equal(res?.status, 403, name);
  assert.equal(db.rows("charge").length, 0);
  assert.equal(db.rows("paymentMethod", { isDefault: true }).length, 1);
});
