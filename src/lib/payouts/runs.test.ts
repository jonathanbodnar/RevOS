import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { installPayoutsDb, payoutsDb, saveRun, type PayoutsDb } from "../test-helpers/payouts-world";
import { calcFee } from "../fees";
import { computeRunLines, createRun } from "./runs";
import { setAutomations } from "./automations";
import { commissionLines } from "./payroll";
import { chargeLine, withCommission } from "./rules";

// Payout runs, payroll and the Automations switch against an in-memory database. Made-up ids.

const SALE = calcFee(150_000).totalCents;
const cfg = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };
const NOW = new Date("2026-12-15T15:00:00Z");

let db: PayoutsDb;
let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  db = payoutsDb();
  installPayoutsDb(db);
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const patient = (id: string, clinicId = "A") => db.customers.push({ id, clinicId, implementorId: "imp", firstName: id, lastName: null, email: null });
const ch = (id: string, over: Record<string, unknown> = {}) => {
  const c = { id, customerId: `cust-${id}`, clinicId: "A", amountCents: SALE, refundedCents: 0, description: "Down payment", createdAt: new Date("2026-12-03T18:00:00Z"), status: "paid", ...over };
  if (!db.customers.some((p) => p.id === c.customerId)) patient(c.customerId as string, c.clinicId as string);
  db.charges.push(c);
  return c;
};

test("a run takes unclaimed payments up to its last day from the floor: a hold captured late is paid by the next run", async () => {
  ch("new"); // this period
  ch("late", { createdAt: new Date("2026-11-20T18:00:00Z") }); // authorized in November, captured after November's run
  const taken = ch("taken", { createdAt: new Date("2026-11-21T18:00:00Z") }); // paid by November's run
  ch("old", { createdAt: new Date("2026-10-20T18:00:00Z") }); // before the clinic's first run: never paid by a run
  saveRun(db, "A", "2026-11-01", "2026-11-30", [chargeLine(taken, cfg, null)]);
  const lines = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.deepEqual(lines.filter((l) => l.chargeId).map((l) => l.chargeId).sort(), ["late", "new"]);
});

test("one commission per patient: only the first payment carries it; installments don't", async () => {
  const i1 = ch("i1", { customerId: "cust-x", amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-11-03T18:00:00Z") });
  ch("i2", { customerId: "cust-x", amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-12-03T18:00:00Z"), description: "Installment payment" });
  ch("i3", { customerId: "cust-x", amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-12-10T18:00:00Z"), description: "Installment payment" });
  saveRun(db, "A", "2026-11-01", "2026-11-30", [chargeLine(i1, cfg, { implementorId: "imp", cents: 14_000 })]);
  const lines = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.deepEqual(lines.map((l) => [l.chargeId, l.implementorFeeCents]), [["i2", 0], ["i3", 0]]);
  assert.equal(lines.reduce((s, l) => s + l.netCents, 0), 50_000, "two $250 halves, no second $140");
});

test("a full refund gives back the commission the run took (not today's rate), on the refund line", async () => {
  const c = ch("full", { createdAt: new Date("2026-11-10T18:00:00Z") });
  saveRun(db, "A", "2026-11-01", "2026-11-30", [withCommission(chargeLine(c, cfg, null), { implementorId: "imp", cents: 12_000 })]);
  c.refundedCents = SALE;
  c.status = "refunded";
  const [line, ...rest] = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.equal(rest.length, 0);
  assert.equal(line.kind, "refund");
  assert.equal(line.implementorFeeCents, -12_000);
  assert.equal(line.netCents, -(75_000 - 12_000));
});

test("reopening a run keeps a sale that a later run already took a refund on", async () => {
  const c = ch("r", { refundedCents: 77_944, createdAt: new Date("2026-11-10T18:00:00Z") });
  const sale = chargeLine({ ...c, refundedCents: 0 }, cfg, { implementorId: "imp", cents: 14_000 });
  const nov = saveRun(db, "A", "2026-11-01", "2026-11-30", [sale], "draft");
  const laterRefund = { ...sale, kind: "refund", lineKey: "charge:r:77944", refundedCentsSnapshot: 77_944, netCents: -37_500, grossCents: -77_944, baseCents: -75_000, clinicShareCents: -37_500, revosShareCents: -37_500, implementorFeeCents: 0 };
  saveRun(db, "A", "2026-12-01", "2026-12-14", [laterRefund as typeof sale]);
  const lines = await computeRunLines("A", "2026-11-01", "2026-11-30", nov.runId, NOW);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, "sale");
  assert.equal(lines[0].netCents, 61_000, "as November paid it; December already took the refund");
});

test("runs follow each other with no gaps", async () => {
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "A", payoutsPaidThrough: null, ...cfg }));
  mock.method(prisma.payoutRun, "findFirst", async () => ({ periodEnd: new Date("2026-11-30T12:00:00Z") }));
  await assert.rejects(createRun({ clinicId: "A", first: "2026-12-05", last: "2026-12-14", actorId: "u", now: NOW }), /next one starts 2026-12-01/);
  mock.restoreAll();
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "A", payoutsPaidThrough: new Date("2026-11-30T12:00:00Z"), ...cfg }));
  mock.method(prisma.payoutRun, "findFirst", async () => null);
  await assert.rejects(createRun({ clinicId: "A", first: "2026-11-15", last: "2026-12-14", actorId: "u", now: NOW }), /already paid this clinic through 2026-11-30/);
});

test("payroll pays each patient once, across installments and Care Credit, and never one already paid", async () => {
  db.payrollRuns.push({ id: "pr-0", periodStart: new Date("2026-11-01T12:00:00Z"), periodEnd: new Date("2026-11-30T12:00:00Z"), status: "paid" });
  ch("c1-down", { customerId: "c1", createdAt: new Date("2026-12-02T18:00:00Z") });
  ch("c1-inst", { customerId: "c1", createdAt: new Date("2026-12-09T18:00:00Z"), description: "Installment payment" });
  ch("c2-card", { customerId: "c2", createdAt: new Date("2026-12-04T18:00:00Z") });
  db.careCredits.push({ id: "c2-cc", customerId: "c2", clinicId: "A", amountCents: 50_000, collectedOn: new Date("2026-12-04T12:00:00Z") });
  db.payrollLines.push({ runId: "pr-0", kind: "commission", lineKey: "commission:sale:c2", customerId: "c2" }); // c2 was paid already
  const lines = await commissionLines("2026-12-01", "2026-12-14");
  assert.deepEqual(lines.map((l) => [l.lineKey, l.chargeId, l.amountCents, l.clinicId]), [["commission:sale:c1", "c1-down", 14_000, "A"]]);
});

test("Automations: no fee twice in a month, no start before the last period or a settled run, one change at a time", async () => {
  let last: { id: string; startOn: Date; endOn: Date | null; monthlyCents: number } | null = { id: "ap-1", startOn: new Date("2026-11-10T12:00:00Z"), endOn: new Date("2026-12-15T12:00:00Z"), monthlyCents: 30_000 };
  let settledEnd: Date | null = null;
  const created: { startOn: Date }[] = [];
  const locks: string[] = [];
  mock.method(prisma, "$executeRaw", async (strings: TemplateStringsArray, ...values: unknown[]) => {
    locks.push(`${strings.join("?")}|${values.join(",")}`);
    return 1;
  });
  Reflect.set(prisma, "clinicAutomationsPeriod", {
    findFirst: async (a: { where: { endOn?: null } }) => ("endOn" in a.where ? null : last),
    create: async (a: { data: { startOn: Date } }) => {
      created.push(a.data);
      return { id: "ap-2", ...a.data };
    },
  });
  mock.method(prisma.payoutRun, "findFirst", async () => (settledEnd ? { periodEnd: settledEnd } : null));
  // Off on Dec 15 after the Dec 10 fee; on again Dec 20 → from Jan 10.
  const again = await setAutomations({ clinicId: "A", enabled: true, monthlyCents: 30_000, startOn: "2026-12-20", actorId: "u", today: "2026-12-20" });
  assert.equal(again.action === "started" && again.startOn, "2027-01-10");
  assert.match(locks[0], /pg_advisory_xact_lock\(hashtext\(\?\)\)\|automations:A/, "the clinic's lock is taken first");
  // Before the last period ended: refused.
  await assert.rejects(setAutomations({ clinicId: "A", enabled: true, monthlyCents: 30_000, startOn: "2026-12-12", actorId: "u", today: "2026-12-20" }), /ran until 2026-12-15/);
  // On a day a settled payout run covers: refused.
  last = null;
  settledEnd = new Date("2026-12-31T12:00:00Z");
  await assert.rejects(setAutomations({ clinicId: "A", enabled: true, monthlyCents: 30_000, startOn: "2026-12-20", actorId: "u", today: "2026-12-20" }), /settled payout run already covers through 2026-12-31/);
  // A later restart that's past the old schedule keeps its day.
  settledEnd = null;
  last = { id: "ap-1", startOn: new Date("2026-11-10T12:00:00Z"), endOn: new Date("2026-12-15T12:00:00Z"), monthlyCents: 30_000 };
  const later = await setAutomations({ clinicId: "A", enabled: true, monthlyCents: 30_000, startOn: "2027-02-01", actorId: "u", today: "2027-02-01" });
  assert.equal(later.action === "started" && later.startOn, "2027-02-01");
});
