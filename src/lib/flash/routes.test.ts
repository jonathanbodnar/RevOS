import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { homePathFor } from "../roles";
import { requireAdmin, requireClinicContext } from "../session";
import { requireCallCenterPage } from "../call-center/access";
import { addDays, dayInTz, nextWorkDay } from "../call-center/time";
import { flashClinics, requireFlashPage } from "./access";
import { loadFlashDay, SAVE_ACTION } from "./server";
import { calcFee } from "../fees";
import { PUT as savePUT } from "../../app/api/flash/[clinicId]/report/route";
import { POST as submitPOST } from "../../app/api/flash/[clinicId]/report/submit/route";
import { POST as eventsPOST } from "../../app/api/flash/events/route";
import { GET as exportGET } from "../../app/api/admin/flash-reports/export/route";
import { PUT as flashAccessPUT } from "../../app/api/admin/users/[id]/flash/route";
import { POST as usersPOST } from "../../app/api/admin/users/route";
import { GET as reportsGET } from "../../app/api/admin/reports/route";
import { POST as payoutsPOST } from "../../app/api/admin/clinic-payouts/route";
import { POST as customersPOST } from "../../app/api/clinic/customers/route";
import { GET as deskGET } from "../../app/api/call-center/[clinicId]/desk/route";
import { GET as teamGET } from "../../app/api/call-center/team/route";

const nextAuth = createRequire(import.meta.url)("next-auth/next");
const TZ = "America/Chicago";
const ctx = (p: Record<string, unknown>) => ({ params: Promise.resolve(p) }) as never;
const put = (body: unknown) => new NextRequest("http://localhost/api/flash/clinic-a/report", { method: "PUT", body: JSON.stringify(body) });
const post = (body: unknown, url = "http://localhost/api/flash/clinic-a/report/submit") =>
  new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
const get = (url: string) => new NextRequest(url, { method: "GET" });

type Session = { user: { id: string; originalRole: string; effectiveClinicId?: string | null } } | null;
const as = (session: Session) => mock.method(nextAuth, "getServerSession", async () => session);
const IMPLEMENTOR: Session = { user: { id: "imp-user", originalRole: "IMPLEMENTOR", effectiveClinicId: null } };
const SUPER: Session = { user: { id: "admin", originalRole: "SUPER_ADMIN", effectiveClinicId: null } };

let restorePrisma: () => void;
let audits: { action: string; metadata: string | null }[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (args: { data: { action: string; metadata: string | null } }) => {
    audits.push(args.data);
    return {};
  });
  mock.method(prisma.auditLog, "findFirst", async () => null);
  // No usual clinic or schedule unless a test sets one (src/lib/implementors/assignments.ts).
  mock.method(prisma.implementor, "findUnique", async () => null);
  mock.method(prisma.teamShift, "findMany", async () => []);
  mock.method(prisma.flashAccess, "findMany", async () => []);
  mock.method(prisma.user, "findUnique", async () => ({
    id: "imp-user",
    name: "Lisa Login",
    email: "lisa@example.com",
    isActive: true,
    implementorId: "imp-1",
    implementor: { name: "Lisa Implementor" },
  }));
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a", name: "Clinic A", isActive: true, state: "TX" }));
  mock.method(prisma.flashAccess, "findUnique", async () => ({ clinicId: "clinic-a" }));
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma, "$transaction", async (ops: Promise<unknown>[]) => Promise.all(ops));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

/** Where a page guard sends this session (the path in Next's redirect error), or null if it lets them in. */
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

test("implementors sign in to /flash and every other area sends them back", async () => {
  assert.equal(homePathFor("IMPLEMENTOR"), "/flash");
  as(IMPLEMENTOR);
  assert.equal(await redirectOf(() => requireClinicContext()), "/flash");
  assert.equal(await redirectOf(() => requireAdmin()), "/");
  assert.equal(await redirectOf(() => requireCallCenterPage()), "/");
  assert.equal(await redirectOf(() => requireFlashPage()), null);
  // Other roles don't get /flash.
  for (const role of ["CLINIC_ADMIN", "PROVIDER", "BILLING_DEPT", "CALL_AGENT"]) {
    as({ user: { id: "u", originalRole: role, effectiveClinicId: null } });
    assert.equal(await redirectOf(() => requireFlashPage()), "/", role);
  }
  // A deactivated implementor is out at once.
  as(IMPLEMENTOR);
  mock.method(prisma.user, "findUnique", async () => ({ id: "imp-user", name: "L", email: "l@x.com", isActive: false, implementorId: null, implementor: null }));
  assert.equal(await redirectOf(() => requireFlashPage()), "/login");
});

test("implementors can't reach admin, clinic or call-center routes", async () => {
  as(IMPLEMENTOR);
  const results: [string, Response | undefined][] = [
    ["call-center desk", await deskGET(get("http://localhost/api/call-center/clinic-a/desk"), ctx({ clinicId: "clinic-a" }))],
    ["call-center team", await teamGET(get("http://localhost/api/call-center/team"))],
    ["admin users", await usersPOST(post({}, "http://localhost/api/admin/users"))],
    ["admin reports", await reportsGET()],
    ["admin payouts", await payoutsPOST(post({}, "http://localhost/api/admin/clinic-payouts"))],
    ["admin flash CSV", await exportGET(get("http://localhost/api/admin/flash-reports/export"))],
    ["admin implementor clinics", await flashAccessPUT(put({ clinicIds: [], implementorId: null }), ctx({ id: "u1" }))],
    ["clinic customers", await customersPOST(post({}, "http://localhost/api/clinic/customers"))],
  ];
  for (const [name, res] of results) assert.ok(res && res.status >= 400 && res.status < 500, `${name}: ${res?.status}`);
});

test("flash routes: signed out 401, other roles 403, a clinic not on their list 404, deactivated 403", async () => {
  const routes = [
    ["save", () => savePUT(put({}), ctx({ clinicId: "clinic-a" }))],
    ["submit", () => submitPOST(post({}), ctx({ clinicId: "clinic-a" }))],
  ] as const;
  mock.method(prisma.flashAccess, "findUnique", async () => null);
  const cases: [Session, number][] = [
    [null, 401],
    [{ user: { id: "u", originalRole: "CLINIC_ADMIN", effectiveClinicId: "clinic-a" } }, 403],
    [{ user: { id: "u", originalRole: "PROVIDER", effectiveClinicId: "clinic-a" } }, 403],
    [{ user: { id: "u", originalRole: "BILLING_DEPT" } }, 403],
    [{ user: { id: "u", originalRole: "CALL_AGENT" } }, 403],
    [IMPLEMENTOR, 404],
  ];
  for (const [session, status] of cases) {
    as(session);
    for (const [name, call] of routes) assert.equal((await call()).status, status, `${name} for ${session?.user.originalRole ?? "signed out"}`);
  }
  // An inactive clinic is a 404 even for super admins.
  as(SUPER);
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a", name: "A", isActive: false }));
  for (const [name, call] of routes) assert.equal((await call()).status, 404, name);
  // Deactivated implementors are out at once.
  as(IMPLEMENTOR);
  mock.method(prisma.user, "findUnique", async () => ({ id: "imp-user", name: "L", email: "l@x.com", isActive: false, implementorId: null, implementor: null }));
  for (const [name, call] of routes) assert.equal((await call()).status, 403, name);
  // Path params that aren't strings never reach the database.
  for (const bad of [null, 123, ["x"], ""]) {
    assert.equal((await savePUT(put({}), ctx({ clinicId: bad }))).status, 400);
  }
});

test("an implementor's clinic list is their FlashAccess rows; other roles get none", async () => {
  const findMany = mock.method(prisma.flashAccess, "findMany", async () => [
    { clinic: { id: "c2", name: "Zeta", state: null } },
    { clinic: { id: "c1", name: "Alpha", state: "TX" } },
  ]);
  mock.method(prisma.clinic, "findMany", async () => []);
  const list = await flashClinics(IMPLEMENTOR as never);
  assert.deepEqual(list.map((c) => c.name), ["Alpha", "Zeta"]);
  const where = (findMany.mock.calls[0].arguments[0] as { where: Record<string, unknown> }).where;
  assert.deepEqual(where, { userId: "imp-user", clinic: { isActive: true } });
  assert.deepEqual(await flashClinics({ user: { id: "x", originalRole: "CALL_AGENT" } } as never), []);
});

// ── Pre-fill ──────────────────────────────────────────────────────────────

type LeadFixture = { id: string; clinicId: string; stage: string; firstName: string | null; lastName: string | null; phone: string; apptAt: Date | null; customerId: string | null };
const LEADS: LeadFixture[] = [
  // 9:00 AM Central on Dec 3.
  { id: "l1", clinicId: "clinic-a", stage: "booked", firstName: "Jane", lastName: "doe", phone: "5550000001", apptAt: new Date("2026-12-03T15:00:00Z"), customerId: "c1" },
  // 11:30 PM Central on Dec 3 (already Dec 4 in UTC): still that day.
  { id: "l2", clinicId: "clinic-a", stage: "showed", firstName: "Mo", lastName: "Ali", phone: "5550000002", apptAt: new Date("2026-12-04T05:30:00Z"), customerId: null },
  // 11:30 PM Central on Dec 2 (Dec 3 in UTC): not that day.
  { id: "l3", clinicId: "clinic-a", stage: "booked", firstName: "Late", lastName: "Night", phone: "5550000003", apptAt: new Date("2026-12-03T05:30:00Z"), customerId: null },
  // Not booked.
  { id: "l4", clinicId: "clinic-a", stage: "new", firstName: "New", lastName: "Lead", phone: "5550000004", apptAt: new Date("2026-12-03T16:00:00Z"), customerId: null },
  // Another clinic.
  { id: "l5", clinicId: "clinic-b", stage: "booked", firstName: "Other", lastName: "Clinic", phone: "5550000005", apptAt: new Date("2026-12-03T16:00:00Z"), customerId: null },
];

function mockLeads() {
  return mock.method(prisma.lead, "findMany", async (args: { where: { clinicId: string; stage?: { in: string[] }; apptAt?: { gte: Date; lt: Date }; id?: { in: string[] } } }) => {
    const w = args.where;
    return LEADS.filter(
      (l) =>
        l.clinicId === w.clinicId &&
        (!w.stage || w.stage.in.includes(l.stage)) &&
        (!w.apptAt || (l.apptAt && l.apptAt >= w.apptAt.gte && l.apptAt < w.apptAt.lt)) &&
        (!w.id || w.id.in.includes(l.id)),
    ).sort((a, b) => (a.apptAt?.getTime() ?? 0) - (b.apptAt?.getTime() ?? 0));
  });
}

test("a new report starts from the clinic's bookings on its clinic-local day, with RevOS payments filled in", async () => {
  mock.method(prisma.flashReport, "findUnique", async () => null);
  mockLeads();
  // Mo has no linked patient, but one patient in the clinic has his number.
  const raw = mock.method(prisma, "$queryRaw", async () => [{ id: "c2", phone: "5550000002" }]);
  const gross = calcFee(150000).totalCents;
  const charges = mock.method(prisma.charge, "findMany", async () => [
    { customerId: "c1", amountCents: gross, refundedCents: 0, status: "paid", description: "Program down payment" },
    { customerId: "c1", amountCents: 26014, refundedCents: 0, status: "paid", description: "Subscription renewal" },
  ]);

  const d = await loadFlashDay({ clinicId: "clinic-a", userId: "imp-user", day: "2026-12-03", tz: TZ });
  assert.equal(d.report, null);
  assert.deepEqual(
    d.rows.map((r) => [r.leadId, r.firstName, r.lastInitial, r.time, r.customerId]),
    [
      ["l1", "Jane", "D", "09:00", "c1"],
      ["l2", "Mo", "A", "23:30", "c2"],
    ],
  );
  assert.equal(d.suggestions.length, 0);
  assert.equal(raw.mock.callCount(), 1);
  // Jane paid in RevOS that day: amount (before the card fee) and method filled in.
  const jane = d.rows[0];
  assert.equal(jane.prefilledPayment, true);
  assert.equal(jane.downPaymentCents, 150000);
  assert.equal(jane.method, "revos");
  assert.equal(jane.revos?.chargedCents, gross);
  assert.equal(d.rows[1].revos, null);
  // Charges are looked up for that clinic-local day only.
  const where = (charges.mock.calls[0].arguments[0] as { where: { createdAt: { gte: Date; lt: Date }; customerId: { in: string[] } } }).where;
  assert.equal(where.createdAt.gte.toISOString(), "2026-12-03T06:00:00.000Z");
  assert.equal(where.createdAt.lt.toISOString(), "2026-12-04T06:00:00.000Z");
  assert.deepEqual(where.customerId.in.sort(), ["c1", "c2"]);
});

test("a saved report keeps its rows and offers other bookings as suggestions", async () => {
  mock.method(prisma.flashReport, "findUnique", async () => ({
    id: "rep-1",
    submittedAt: null,
    notes: "Follow up with the front desk",
    consults: [
      {
        id: "row-walkin",
        leadId: null,
        customerId: null,
        firstName: "Walk",
        lastInitial: "I",
        time: "13:00",
        status: "not_sold",
        downPaymentCents: null,
        downPaymentDay: null,
        method: null,
        methodOther: null,
        rpaFiled: false,
      },
      {
        id: "row-l1",
        leadId: "l1",
        customerId: "c1",
        firstName: "Jane",
        lastInitial: "D",
        time: "09:00",
        status: "sold",
        downPaymentCents: 120000,
        downPaymentDay: "2026-12-03",
        method: "care_credit",
        methodOther: null,
        rpaFiled: true,
      },
    ],
  }));
  mockLeads();
  mock.method(prisma, "$queryRaw", async () => []);
  mock.method(prisma.charge, "findMany", async () => []);
  const d = await loadFlashDay({ clinicId: "clinic-a", userId: "imp-user", day: "2026-12-03", tz: TZ });
  assert.equal(d.report?.notes, "Follow up with the front desk");
  assert.deepEqual(d.rows.map((r) => r.id), ["row-walkin", "row-l1"]);
  assert.equal(d.rows[1].method, "care_credit", "what they entered wins");
  assert.deepEqual(d.suggestions.map((s) => s.leadId), ["l2"]);
});

// ── Save and submit ───────────────────────────────────────────────────────

const today = () => dayInTz(new Date(), TZ);
type TestRow = {
  id: string;
  leadId: string | null;
  customerId: string | null;
  firstName: string;
  lastInitial: string;
  time: string | null;
  status: string | null;
  downPaymentCents: number | null;
  downPaymentDay: string | null;
  method: string | null;
  methodOther: string | null;
  rpaFiled: boolean;
};
const rowsFor = (): TestRow[] => [
  {
    id: "row-00000001",
    leadId: "l1",
    customerId: "c1",
    firstName: "Zelda",
    lastInitial: "Q",
    time: "09:00",
    status: "sold",
    downPaymentCents: 150000,
    downPaymentDay: null,
    method: "revos",
    methodOther: null,
    rpaFiled: true,
  },
  { id: "row-00000002", leadId: "l2", customerId: null, firstName: "Yusuf", lastInitial: "P", time: "10:00", status: "nq", downPaymentCents: null, downPaymentDay: null, method: null, methodOther: null, rpaFiled: false },
  { id: "row-00000003", leadId: "l3", customerId: null, firstName: "Xavier", lastInitial: "R", time: "11:00", status: "push", downPaymentCents: null, downPaymentDay: null, method: null, methodOther: null, rpaFiled: false },
  { id: "row-00000004", leadId: null, customerId: null, firstName: "Wanda", lastInitial: "S", time: null, status: "sold", downPaymentCents: 50000, downPaymentDay: null, method: "cash", methodOther: null, rpaFiled: false },
];

/** A fresh report with the four rows above, the leads booked today. */
function mockSubmitWorld(opts: { synced?: boolean; leadUpdateFails?: boolean; submittedAt?: Date | null } = {}) {
  const day = today();
  const appt = new Date(`${day}T17:00:00Z`);
  const leads = [
    { id: "l1", stage: "booked", apptAt: appt, customerId: null },
    { id: "l2", stage: "booked", apptAt: appt, customerId: null },
    { id: "l3", stage: "booked", apptAt: appt, customerId: null },
  ];
  mock.method(prisma.flashReport, "findUnique", async () =>
    opts.submittedAt === undefined ? null : { id: "rep-1", submittedAt: opts.submittedAt, consults: [] },
  );
  mock.method(prisma.lead, "findMany", async (args: { where: { id: { in: string[] } } }) => leads.filter((l) => args.where.id.in.includes(l.id)));
  mock.method(prisma.customer, "findMany", async () => [{ id: "c1" }]);
  mock.method(prisma.flashReport, "upsert", async () => ({ id: "rep-1", submittedAt: opts.submittedAt ?? null }));
  const reportUpdate = mock.method(prisma.flashReport, "update", async () => ({}));
  mock.method(prisma.flashConsult, "deleteMany", async () => ({ count: 0 }));
  const created = mock.method(prisma.flashConsult, "create", async () => ({}));
  const consultUpdate = mock.method(prisma.flashConsult, "update", async () => ({}));
  mock.method(prisma.flashConsult, "findMany", async () =>
    rowsFor()
      .filter((r) => r.leadId)
      .map((r) => ({ id: r.id, leadId: r.leadId, customerId: r.customerId, status: r.status, leadSyncedStatus: opts.synced ? r.status : null })),
  );
  const leadUpdate = mock.method(prisma.lead, "updateMany", async () => {
    if (opts.leadUpdateFails) throw new Error("database is down");
    return { count: 1 };
  });
  const activity = mock.method(prisma.leadActivity, "create", async () => ({}));
  return { day, reportUpdate, created, consultUpdate, leadUpdate, activity };
}

function mockSlack(status = 200) {
  const prev = process.env.FLASH_REPORT_SLACK_WEBHOOK_URL;
  process.env.FLASH_REPORT_SLACK_WEBHOOK_URL = "https://hooks.slack.test/flash";
  const calls: { url: string; body: string }[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string, init: { body: string }) => {
    calls.push({ url, body: init.body });
    return new Response("ok", { status });
  });
  return {
    calls,
    restore: () => {
      fetchMock.mock.restore();
      if (prev === undefined) delete process.env.FLASH_REPORT_SLACK_WEBHOOK_URL;
      else process.env.FLASH_REPORT_SLACK_WEBHOOK_URL = prev;
    },
  };
}

const NAMES = ["Zelda", "Yusuf", "Xavier", "Wanda", "Q.", "P.", "R.", "S."];

test("submit tells the call center what happened and posts numbers (no names) to Slack", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld();
  const slack = mockSlack();
  try {
    const res = await submitPOST(post({ day: w.day, rows: rowsFor(), notes: "Zelda wants a call back" }), ctx({ clinicId: "clinic-a" }));
    const body = (await res.json()) as { ok: boolean; leadsUpdated: number; slack: string; submittedLabel: string };
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.leadsUpdated, 3);
    assert.equal(body.slack, "sent");
    assert.match(body.submittedLabel, /\d:\d\d [AP]M/);

    // submittedAt is stamped.
    assert.ok((w.reportUpdate.mock.calls[0].arguments[0] as { data: { submittedAt: Date } }).data.submittedAt instanceof Date);
    // Rows are stored with first name + last initial only.
    const stored = w.created.mock.calls.map((c) => (c.arguments[0] as { data: Record<string, unknown> }).data);
    assert.deepEqual(stored.map((s) => [s.firstName, s.lastInitial, s.status, s.position]), [
      ["Zelda", "Q", "sold", 0],
      ["Yusuf", "P", "nq", 1],
      ["Xavier", "R", "push", 2],
      ["Wanda", "S", "sold", 3],
    ]);

    // The leads: Sold → showed (patient linked), NQ → not qualified, Push → rebook from the next work day.
    const updates = w.leadUpdate.mock.calls.map((c) => c.arguments[0] as { where: { id: string; clinicId: string }; data: Record<string, unknown> });
    const byLead = new Map(updates.map((u) => [u.where.id, u]));
    assert.equal(byLead.get("l1")?.data.stage, "showed");
    assert.equal(byLead.get("l1")?.data.customerId, "c1");
    assert.equal(byLead.get("l2")?.data.stage, "dnq");
    assert.equal(byLead.get("l3")?.data.stage, "resched");
    assert.equal(byLead.get("l3")?.data.nextDueDay, nextWorkDay(w.day, [1, 2, 3, 4, 5]));
    assert.equal(byLead.get("l3")?.data.apptAt, null);
    for (const u of updates) assert.equal(u.where.clinicId, "clinic-a", "only this clinic's leads");
    // History rows the desk shows, kind "flash".
    const acts = w.activity.mock.calls.map((c) => (c.arguments[0] as { data: { kind: string; outcome: string; leadId: string } }).data);
    assert.deepEqual(
      acts.map((a) => [a.leadId, a.kind, a.outcome]),
      [
        ["l1", "flash", "flash_sold"],
        ["l2", "flash", "flash_nq"],
        ["l3", "flash", "flash_push"],
      ],
    );
    // Remembered, so a resubmit doesn't log them again.
    assert.deepEqual(
      w.consultUpdate.mock.calls.map((c) => (c.arguments[0] as { data: { leadSyncedStatus?: string } }).data.leadSyncedStatus),
      ["sold", "nq", "push"],
    );

    // Slack: clinic, implementor, numbers; never a patient's name, initial or the notes.
    assert.equal(slack.calls.length, 1);
    const text = (JSON.parse(slack.calls[0].body) as { text: string }).text;
    assert.match(text, /Clinic A/);
    assert.match(text, /Implementor: Lisa Implementor/);
    assert.match(text, /Consults: 4 · Sold 2 · Not sold 0 · NQ 1 · Push 1/);
    assert.match(text, /Close ratio: 50%/);
    assert.match(text, /\/admin\/flash-reports\/rep-1/);
    for (const n of NAMES) assert.ok(!text.includes(n), `${n} in Slack`);
    assert.ok(!text.includes("call back"), "notes in Slack");

    // Telemetry: the submit and the Slack post, no names or notes.
    const actions = audits.map((a) => a.action);
    assert.ok(actions.includes("flash_report.submit"));
    assert.ok(actions.includes("flash_report.slack"));
    for (const a of audits) for (const n of [...NAMES, "call back"]) assert.ok(!(a.metadata ?? "").includes(n), `${n} in ${a.action}`);
    const submitMeta = JSON.parse(audits.find((a) => a.action === "flash_report.submit")!.metadata!) as Record<string, unknown>;
    assert.equal(submitMeta.sold, 2);
    assert.equal(submitMeta.resubmit, false);
    assert.deepEqual(submitMeta.leadSync, { updated: 3, unchanged: 0, skipped: 0, failed: 0 });
  } finally {
    slack.restore();
  }
});

test("submitting again doesn't touch leads already updated", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld({ synced: true, submittedAt: null });
  const slack = mockSlack();
  try {
    const res = await submitPOST(post({ day: w.day, rows: rowsFor(), notes: null }), ctx({ clinicId: "clinic-a" }));
    assert.equal(res.status, 200);
    assert.equal(w.leadUpdate.mock.callCount(), 0);
    assert.equal(w.activity.mock.callCount(), 0);
  } finally {
    slack.restore();
  }
});

test("a failing call-center update or Slack never fails the submit", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld({ leadUpdateFails: true });
  const slack = mockSlack(500);
  try {
    const res = await submitPOST(post({ day: w.day, rows: rowsFor(), notes: null }), ctx({ clinicId: "clinic-a" }));
    const body = (await res.json()) as { leadSyncFailed: boolean; slack: string };
    assert.equal(res.status, 200);
    assert.equal(body.leadSyncFailed, true);
    assert.equal(body.slack, "rejected");
    const slackMeta = JSON.parse(audits.find((a) => a.action === "flash_report.slack")!.metadata!) as Record<string, unknown>;
    assert.equal(slackMeta.sent, false);
    assert.equal(slackMeta.httpStatus, 500);
  } finally {
    slack.restore();
  }
});

test("without the Slack webhook nothing is sent, and that's recorded", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld();
  const prev = process.env.FLASH_REPORT_SLACK_WEBHOOK_URL;
  delete process.env.FLASH_REPORT_SLACK_WEBHOOK_URL;
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response("ok"));
  try {
    const res = await submitPOST(post({ day: w.day, rows: rowsFor(), notes: null }), ctx({ clinicId: "clinic-a" }));
    assert.equal(res.status, 200);
    assert.equal(fetchMock.mock.callCount(), 0);
    const meta = JSON.parse(audits.find((a) => a.action === "flash_report.slack")!.metadata!) as Record<string, unknown>;
    assert.equal(meta.status, "no_channel");
  } finally {
    if (prev !== undefined) process.env.FLASH_REPORT_SLACK_WEBHOOK_URL = prev;
  }
});

test("submit is refused until Sold rows have the down payment and method", async () => {
  as(IMPLEMENTOR);
  mockSubmitWorld();
  const rows = rowsFor();
  rows[3] = { ...rows[3], method: null };
  const res = await submitPOST(post({ day: today(), rows, notes: null }), ctx({ clinicId: "clinic-a" }));
  const body = (await res.json()) as { problems: string[] };
  assert.equal(res.status, 400);
  assert.deepEqual(body.problems, ["Wanda S.: pick how the down payment was paid."]);
  assert.ok(!audits.some((a) => a.action === "flash_report.submit"));
});

test("autosave is logged at most once per report per 10 minutes", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld();
  let recent = false;
  mock.method(prisma.auditLog, "findFirst", async () => (recent ? { id: "a1" } : null));
  const body = { day: w.day, rows: rowsFor(), notes: "x" };
  assert.equal((await savePUT(put(body), ctx({ clinicId: "clinic-a" }))).status, 200);
  recent = true;
  assert.equal((await savePUT(put(body), ctx({ clinicId: "clinic-a" }))).status, 200);
  assert.equal(audits.filter((a) => a.action === SAVE_ACTION).length, 1);
  // Saving never touches the call center; only submit does.
  assert.equal(w.leadUpdate.mock.callCount(), 0);
});

test("a report submitted on an earlier day is locked; future and too-old days are refused", async () => {
  as(IMPLEMENTOR);
  mockSubmitWorld({ submittedAt: new Date(Date.now() - 3 * 86400_000) });
  const res = await savePUT(put({ day: today(), rows: [], notes: null }), ctx({ clinicId: "clinic-a" }));
  assert.equal(res.status, 409);
  for (const day of [addDays(today(), 1), addDays(today(), -40)]) {
    assert.equal((await savePUT(put({ day, rows: [], notes: null }), ctx({ clinicId: "clinic-a" }))).status, 400, day);
  }
  // Super admins can go further back.
  as(SUPER);
  mockSubmitWorld();
  assert.equal((await savePUT(put({ day: addDays(today(), -40), rows: [], notes: null }), ctx({ clinicId: "clinic-a" }))).status, 200);
});

test("leads and patients from another clinic are dropped on save", async () => {
  as(IMPLEMENTOR);
  const w = mockSubmitWorld();
  mock.method(prisma.lead, "findMany", async () => []);
  mock.method(prisma.customer, "findMany", async () => []);
  const res = await savePUT(put({ day: w.day, rows: rowsFor().slice(0, 1), notes: null }), ctx({ clinicId: "clinic-a" }));
  assert.equal(res.status, 200);
  const data = (w.created.mock.calls[0].arguments[0] as { data: { leadId: string | null; customerId: string | null } }).data;
  assert.equal(data.leadId, null);
  assert.equal(data.customerId, null);
});

// ── Admin CSV and telemetry ───────────────────────────────────────────────

test("the CSV is for super admins and billing only, and every export is logged", async () => {
  mock.method(prisma.flashReport, "findMany", async () => [
    {
      id: "rep-1",
      day: "2026-12-03",
      clinicId: "clinic-a",
      userId: "imp-user",
      implementorId: "imp-1",
      submittedAt: new Date("2026-12-04T00:42:00Z"),
      clinic: { id: "clinic-a", name: "Clinic A" },
      implementor: { id: "imp-1", name: "Lisa Implementor" },
      user: { name: "Lisa Login", email: "lisa@example.com" },
      consults: [
        { firstName: "Jane", lastInitial: "D", time: "09:00", status: "sold", downPaymentCents: 150000, downPaymentDay: "2026-12-03", method: "care_credit", methodOther: null, rpaFiled: true },
      ],
    },
  ]);
  const url = "http://localhost/api/admin/flash-reports/export?from=2026-12-01&to=2026-12-31";
  for (const [session, status] of [
    [null, 401],
    [IMPLEMENTOR, 403],
    [{ user: { id: "u", originalRole: "CLINIC_ADMIN", effectiveClinicId: "clinic-a" } }, 403],
    [{ user: { id: "u", originalRole: "PROVIDER", effectiveClinicId: "clinic-a" } }, 403],
    [{ user: { id: "u", originalRole: "CALL_AGENT" } }, 403],
  ] as [Session, number][]) {
    as(session);
    assert.equal((await exportGET(get(url))).status, status, session?.user.originalRole ?? "signed out");
  }
  assert.equal(audits.filter((a) => a.action === "flash_report.export").length, 0);
  for (const role of ["SUPER_ADMIN", "BILLING_DEPT"]) {
    as({ user: { id: "a", originalRole: role } });
    const res = await exportGET(get(url));
    assert.equal(res.status, 200, role);
    assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
    const csv = await res.text();
    assert.match(csv, /^Day,Clinic,Implementor/);
    assert.match(csv, /2026-12-03,Clinic A,Lisa Implementor,Lisa Login,yes,Jane,D,09:00,Sold,1500\.00,2026-12-03,Care Credit,yes,250\.00,2027-01-02/);
  }
  const exports = audits.filter((a) => a.action === "flash_report.export");
  assert.equal(exports.length, 2);
  assert.equal((JSON.parse(exports[0].metadata!) as { rows: number }).rows, 1);
  assert.ok(!exports[0].metadata!.includes("Jane"));
});

test("taps and errors are recorded only for flash users and known events", async () => {
  as({ user: { id: "u", originalRole: "CLINIC_ADMIN", effectiveClinicId: "clinic-a" } });
  assert.equal((await eventsPOST(post({ action: "ui.flash.error", reason: "network" }, "http://localhost/api/flash/events"))).status, 403);
  as(IMPLEMENTOR);
  assert.equal((await eventsPOST(post({ action: "customer.delete" }, "http://localhost/api/flash/events"))).status, 400);
  assert.equal((await eventsPOST(post({ action: "ui.flash.set_status", status: "sold", fromCallCenter: true, paidInRevos: false, firstName: "Jane" }, "http://localhost/api/flash/events"))).status, 200);
  assert.equal((await eventsPOST(post({ action: "ui.flash.error", reason: "save_failed", status: 500, day: "2026-12-03" }, "http://localhost/api/flash/events"))).status, 200);
  assert.deepEqual(audits.map((a) => a.action), ["ui.flash.set_status", "ui.flash.error"]);
  assert.ok(!audits[0].metadata!.includes("Jane"), "unknown fields are dropped");
});

test("only super admins set an implementor's clinics and record", async () => {
  as(SUPER);
  mock.method(prisma.user, "findUnique", async () => ({ id: "u1", role: "CALL_AGENT", implementorId: null }));
  assert.equal((await flashAccessPUT(put({ clinicIds: [], implementorId: null }), ctx({ id: "u1" }))).status, 400);
  mock.method(prisma.user, "findUnique", async () => ({ id: "u1", role: "IMPLEMENTOR", implementorId: null }));
  mock.method(prisma.clinic, "count", async () => 1);
  mock.method(prisma.implementor, "findUnique", async () => ({ id: "imp-1" }));
  const userUpdate = mock.method(prisma.user, "update", async () => ({}));
  mock.method(prisma.flashAccess, "deleteMany", async () => ({ count: 0 }));
  const upsert = mock.method(prisma.flashAccess, "upsert", async () => ({}));
  const res = await flashAccessPUT(put({ clinicIds: ["clinic-a0000"], implementorId: "imp-1" }), ctx({ id: "u1" }));
  assert.equal(res.status, 200);
  assert.equal(upsert.mock.callCount(), 1);
  assert.deepEqual((userUpdate.mock.calls[0].arguments[0] as { data: unknown }).data, { implementorId: "imp-1" });
  assert.ok(audits.some((a) => a.action === "user.flash_access"));
});
