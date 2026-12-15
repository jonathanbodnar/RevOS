import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { calcFee } from "../fees";
import { computeRunLines, createRun } from "./runs";
import { setAutomations } from "./automations";
import { commissionLines } from "./payroll";
import { chargeLine } from "./rules";

// Payout runs, payroll and the Automations switch against a mocked database. Made-up ids.

const IMP = { id: "imp-1", name: "Sam", commissionCents: 14_000 };
const SALE = calcFee(150_000).totalCents;
const cfg = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };
const NOW = new Date("2026-12-15T15:00:00Z");

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

type Ch = { id: string; customerId: string; clinicId: string; amountCents: number; refundedCents: number; description: string; createdAt: Date };
type Line = { runId: string; lineKey: string; kind: string; chargeId?: string | null; careCreditId?: string | null; outsidePaymentId?: string | null; automationsPeriodId?: string | null; implementorId?: string | null; refundedCentsSnapshot?: number; grossCents?: number; baseCents?: number; clinicShareCents?: number; revosShareCents?: number; implementorFeeCents?: number; netCents?: number; run: { clinicId: string; status: string } };
const ch = (id: string, over: Partial<Ch> = {}): Ch => ({ id, customerId: `cust-${id}`, clinicId: "A", amountCents: SALE, refundedCents: 0, description: "Down payment", createdAt: new Date("2026-12-03T18:00:00Z"), ...over });
const saved = (runId: string, clinicId: string, status: string, l: ReturnType<typeof chargeLine>): Line => ({ runId, ...l, run: { clinicId, status } });
const within = (d: Date, w: { gte?: Date; lt?: Date } | undefined) => !w || ((!w.gte || d >= w.gte) && (!w.lt || d < w.lt));

/** A small world: charges, saved lines, Care Credit, outside payments and Automations periods. */
function world(opts: { charges: Ch[]; lines?: Line[]; firstRunStart?: string | null; outside?: { id: string; customerId: string; clinicId: string; amountCents: number; collectedOn: Date }[]; periods?: { id: string; startOn: Date; endOn: Date | null; monthlyCents: number }[] }) {
  const lines = opts.lines ?? [];
  mock.method(prisma.clinic, "findUnique", async () => ({ ...cfg, payoutsPaidThrough: null }));
  mock.method(prisma.payoutRun, "findFirst", async () => (opts.firstRunStart ? { periodStart: new Date(`${opts.firstRunStart}T12:00:00Z`) } : null));
  mock.method(prisma.charge, "findMany", async (a: { where: Record<string, unknown> }) => {
    const w = a.where as { clinicId?: string; createdAt?: { gte?: Date; lt?: Date }; refundedCents?: unknown; customerId?: { in: string[] } };
    const withCustomer = (c: Ch) => ({ ...c, customer: { implementor: IMP } });
    if (w.customerId) return opts.charges.filter((c) => w.customerId!.in.includes(c.customerId) && !/renewal/i.test(c.description)); // sale anchors
    if (w.refundedCents) return opts.charges.filter((c) => c.refundedCents > 0).map(withCustomer);
    return opts.charges.filter((c) => c.clinicId === w.clinicId && within(c.createdAt, w.createdAt)).map(withCustomer);
  });
  mock.method(prisma.careCredit, "findMany", async () => []);
  mock.method(prisma.outsidePayment, "findMany", async (a: { where: Record<string, unknown> }) => {
    const w = a.where as { clinicId?: string; customerId?: { in: string[] }; collectedOn?: { gte?: Date; lt?: Date } };
    const all = opts.outside ?? [];
    if (w.customerId) return all.filter((o) => w.customerId!.in.includes(o.customerId)).map((o) => ({ ...o, importBatchId: null }));
    return all.filter((o) => o.clinicId === w.clinicId && within(o.collectedOn, w.collectedOn)).map((o) => ({ ...o, method: "cash", implementor: IMP }));
  });
  mock.method(prisma.clinicAutomationsPeriod, "findMany", async () => opts.periods ?? []);
  mock.method(prisma.payoutLine, "findMany", async (a: { where: Record<string, { in: string[] }> }) => {
    const [field, cond] = Object.entries(a.where)[0];
    return lines.filter((l) => cond.in.includes((l as Record<string, unknown>)[field] as string));
  });
}

test("a run takes unclaimed payments up to its last day from the floor: a hold captured late is paid by the next run", async () => {
  world({
    firstRunStart: "2026-11-01",
    charges: [
      ch("new"), // this period
      ch("late", { createdAt: new Date("2026-11-20T18:00:00Z") }), // authorized in November, captured after November's run
      ch("taken", { createdAt: new Date("2026-11-21T18:00:00Z") }), // paid by November's run
      ch("old", { createdAt: new Date("2026-10-20T18:00:00Z") }), // before the clinic's first run: never paid by a run
    ],
    lines: [saved("nov", "A", "paid", chargeLine(ch("taken", { createdAt: new Date("2026-11-21T18:00:00Z") }), cfg, null))],
  });
  const lines = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.deepEqual(lines.map((l) => l.chargeId).sort(), ["late", "new"]);
});

test("one commission per sale: only the patient's first payment carries it; installments don't", async () => {
  const cust = "cust-x";
  world({
    firstRunStart: "2026-11-01",
    charges: [
      ch("i1", { customerId: cust, amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-11-03T18:00:00Z") }),
      ch("i2", { customerId: cust, amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-12-03T18:00:00Z"), description: "Installment payment" }),
      ch("i3", { customerId: cust, amountCents: calcFee(50_000).totalCents, createdAt: new Date("2026-12-10T18:00:00Z"), description: "Installment payment" }),
    ],
    lines: [saved("nov", "A", "paid", chargeLine(ch("i1", { customerId: cust, amountCents: calcFee(50_000).totalCents }), cfg, { implementorId: IMP.id, cents: 14_000 }))],
  });
  const lines = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.deepEqual(lines.map((l) => [l.chargeId, l.implementorFeeCents]), [["i2", 0], ["i3", 0]]);
  assert.equal(lines.reduce((s, l) => s + l.netCents, 0), 50_000, "two $250 halves, no second $140");
});

test("a patient who moved: the partial refund goes back to the clinic whose run paid the sale", async () => {
  const moved = ch("mv", { clinicId: "B", refundedCents: 77_944 }); // now at clinic B
  const paidByA = saved("a-nov", "A", "paid", chargeLine({ ...moved, refundedCents: 0 }, cfg, { implementorId: IMP.id, cents: 14_000 }));
  world({ firstRunStart: "2026-11-01", charges: [moved], lines: [paidByA] });
  const forA = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.equal(forA.length, 1);
  assert.equal(forA[0].kind, "refund");
  assert.equal(forA[0].implementorFeeCents, 0, "half is still collected: the commission stays");
  assert.ok(forA[0].netCents < 0);
  const forB = await computeRunLines("B", "2026-12-01", "2026-12-14", null, NOW);
  assert.equal(forB.length, 0, "clinic B never paid this sale");
});

test("a full refund takes back the commission the saved line carried", async () => {
  const c = ch("full", { refundedCents: SALE, createdAt: new Date("2026-11-10T18:00:00Z") });
  world({ firstRunStart: "2026-11-01", charges: [c], lines: [saved("nov", "A", "paid", chargeLine({ ...c, refundedCents: 0 }, cfg, { implementorId: IMP.id, cents: 12_000 }))] });
  const [line] = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  assert.equal(line.implementorFeeCents, -12_000, "from the saved line, not the implementor's rate today");
  assert.equal(line.netCents, -(75_000 - 12_000));
});

test("reopening a run keeps a sale that a later run already took a refund on", async () => {
  const c = ch("r", { refundedCents: 77_944, createdAt: new Date("2026-11-10T18:00:00Z") });
  const sale = chargeLine({ ...c, refundedCents: 0 }, cfg, { implementorId: IMP.id, cents: 14_000 });
  const laterRefund = { ...sale, kind: "refund", lineKey: "charge:r:77944", refundedCentsSnapshot: 77_944, netCents: -37_500, grossCents: -77_944, baseCents: -75_000, clinicShareCents: -37_500, revosShareCents: -37_500, implementorFeeCents: 0 };
  world({ firstRunStart: "2026-11-01", charges: [c], lines: [saved("nov", "A", "draft", sale), { ...laterRefund, runId: "dec", run: { clinicId: "A", status: "paid" } }] });
  const lines = await computeRunLines("A", "2026-11-01", "2026-11-30", "nov", NOW);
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

test("payroll pays each sale once, keyed by patient, even across installments and Care Credit", async () => {
  mock.method(prisma.payrollRun, "findFirst", async () => ({ periodStart: new Date("2026-11-01T12:00:00Z") }));
  mock.method(prisma.charge, "findMany", async (a: { where: Record<string, unknown>; distinct?: unknown }) => {
    if (a.distinct) return [{ customerId: "c1" }, { customerId: "c2" }];
    return [
      { id: "c1-down", customerId: "c1", createdAt: new Date("2026-12-02T18:00:00Z"), amountCents: SALE, refundedCents: 0, description: "Down payment" },
      { id: "c1-inst", customerId: "c1", createdAt: new Date("2026-12-09T18:00:00Z"), amountCents: SALE, refundedCents: 0, description: "Installment payment" },
      { id: "c2-card", customerId: "c2", createdAt: new Date("2026-12-04T18:00:00Z"), amountCents: SALE, refundedCents: 0, description: "Down payment" },
    ];
  });
  mock.method(prisma.careCredit, "findMany", async (a: { distinct?: unknown }) =>
    a.distinct ? [{ customerId: "c2" }] : [{ id: "c2-cc", customerId: "c2", collectedOn: new Date("2026-12-04T20:00:00Z"), importBatchId: null }],
  );
  mock.method(prisma.outsidePayment, "findMany", async () => []);
  mock.method(prisma.customer, "findMany", async () => [
    { id: "c1", clinicId: "A", implementor: IMP },
    { id: "c2", clinicId: "A", implementor: IMP },
  ]);
  mock.method(prisma.payrollLine, "findMany", async () => [{ lineKey: "commission:sale:c2" }]); // c2 was paid already
  const lines = await commissionLines("2026-12-01", "2026-12-14");
  assert.deepEqual(lines.map((l) => [l.lineKey, l.chargeId, l.amountCents]), [["commission:sale:c1", "c1-down", 14_000]]);
});

test("Automations: no fee twice in a month, no start before the last period or a settled run", async () => {
  let last: { id: string; startOn: Date; endOn: Date | null; monthlyCents: number } | null = { id: "ap-1", startOn: new Date("2026-11-10T12:00:00Z"), endOn: new Date("2026-12-15T12:00:00Z"), monthlyCents: 30_000 };
  let settledEnd: Date | null = null;
  const created: { startOn: Date }[] = [];
  mock.method(prisma.clinicAutomationsPeriod, "findFirst", async (a: { where: { endOn?: null } }) => ("endOn" in a.where ? null : last));
  mock.method(prisma.payoutRun, "findFirst", async () => (settledEnd ? { periodEnd: settledEnd } : null));
  mock.method(prisma.clinicAutomationsPeriod, "create", async (a: { data: { startOn: Date } }) => {
    created.push(a.data);
    return { id: "ap-2", ...a.data };
  });
  // Off on Dec 15 after the Dec 10 fee; on again Dec 20 → from Jan 10.
  const again = await setAutomations({ clinicId: "A", enabled: true, monthlyCents: 30_000, startOn: "2026-12-20", actorId: "u", today: "2026-12-20" });
  assert.equal(again.action === "started" && again.startOn, "2027-01-10");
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
