import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { calcFee } from "../fees";
import { computeRunLines } from "./runs";
import { setAutomations } from "./automations";

// Payout runs and the Automations switch against a mocked database. Made-up ids.

const IMP = { id: "imp-1", name: "Sam", commissionCents: 14_000 };
const SALE = calcFee(150_000).totalCents;

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

function world(taken: { lineKey: string; chargeId?: string; careCreditId?: string; outsidePaymentId?: string; refundedCentsSnapshot?: number; status: string }[]) {
  mock.method(prisma.clinic, "findUnique", async () => ({ revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 }));
  mock.method(prisma.charge, "findMany", async (a: { where: Record<string, unknown> }) => {
    if ("refundedCents" in a.where) {
      // Charges with refunds: one an earlier settled run paid in full, one still on a draft.
      return [
        { id: "ch-old", customerId: "c-1", amountCents: SALE, refundedCents: SALE, description: "Down payment", createdAt: new Date("2026-11-20T18:00:00Z"), customer: { implementor: IMP } },
        { id: "ch-draft", customerId: "c-2", amountCents: SALE, refundedCents: 10_000, description: "Down payment", createdAt: new Date("2026-11-21T18:00:00Z"), customer: { implementor: IMP } },
      ];
    }
    return [
      { id: "ch-new", customerId: "c-3", amountCents: SALE, refundedCents: 0, description: "Down payment", createdAt: new Date("2026-12-03T18:00:00Z"), customer: { implementor: IMP } },
      { id: "ch-taken", customerId: "c-4", amountCents: SALE, refundedCents: 0, description: "Down payment", createdAt: new Date("2026-12-04T18:00:00Z"), customer: { implementor: null } },
      { id: "ch-renew", customerId: "c-5", amountCents: calcFee(25_000).totalCents, refundedCents: 0, description: "Subscription renewal", createdAt: new Date("2026-12-06T02:00:00Z"), customer: { implementor: IMP } },
    ];
  });
  mock.method(prisma.careCredit, "findMany", async () => []);
  mock.method(prisma.outsidePayment, "findMany", async () => [
    { id: "op-1", customerId: "c-6", amountCents: 150_000, collectedOn: new Date("2026-12-05T12:00:00Z"), method: "cash", implementor: IMP },
  ]);
  mock.method(prisma.clinicAutomationsPeriod, "findMany", async () => [
    { id: "ap-1", clinicId: "clinic-1", startOn: new Date("2026-11-10T00:00:00Z"), endOn: null, monthlyCents: 30_000 },
  ]);
  mock.method(prisma.payoutLine, "findMany", async () =>
    taken.map((t) => ({ lineKey: t.lineKey, chargeId: t.chargeId ?? null, careCreditId: t.careCreditId ?? null, outsidePaymentId: t.outsidePaymentId ?? null, refundedCentsSnapshot: t.refundedCentsSnapshot ?? 0, run: { status: t.status } })),
  );
}

test("a run takes the period's payments no other run has, and refunds since a settled run paid out", async () => {
  world([
    { lineKey: "charge:ch-old:0", chargeId: "ch-old", status: "paid" },
    { lineKey: "charge:ch-draft:0", chargeId: "ch-draft", status: "draft" },
    { lineKey: "charge:ch-taken:0", chargeId: "ch-taken", status: "draft" },
    { lineKey: "automations:ap-1:2026-11-10", status: "paid" },
  ]);
  const lines = await computeRunLines("clinic-1", "2026-12-01", "2026-12-14", null, new Date("2026-12-15T15:00:00Z"));
  const byKey = new Map(lines.map((l) => [l.lineKey, l]));
  assert.ok(byKey.has("charge:ch-new:0"), "this period's sale");
  assert.equal(byKey.get("charge:ch-new:0")?.netCents, 61_000);
  assert.ok(!lines.some((l) => l.chargeId === "ch-taken"), "another run already has it");
  assert.equal(byKey.get("charge:ch-renew:0")?.netCents, 17_500);
  assert.equal(byKey.get("outside:op-1")?.netCents, -89_000);
  const refund = byKey.get(`charge:ch-old:${SALE}`);
  assert.ok(refund, "the settled sale's full refund comes back on this run");
  assert.equal(refund.kind, "refund");
  assert.equal(refund.netCents, -61_000);
  assert.ok(!lines.some((l) => l.chargeId === "ch-draft"), "a charge on another draft gets its refund when that draft is recomputed");
  assert.ok(byKey.has("automations:ap-1:2026-12-10"), "December's Automations fee");
  assert.ok(!byKey.has("automations:ap-1:2026-11-10"), "November's was on an earlier run");
  assert.equal(lines.reduce((s, l) => s + l.netCents, 0), 61_000 + 17_500 - 89_000 - 61_000 - 30_000);
});

test("a run that ends before today doesn't take a future Automations fee", async () => {
  world([]);
  const lines = await computeRunLines("clinic-1", "2026-12-01", "2026-12-09", null, new Date("2026-12-15T15:00:00Z"));
  assert.ok(!lines.some((l) => l.kind === "automations"), "the 10th is after the period");
});

test("the Automations switch: on, a fee change from the next fee day, and off", async () => {
  let open: { id: string; clinicId: string; startOn: Date; endOn: Date | null; monthlyCents: number } | null = null;
  const created: unknown[] = [];
  const updated: unknown[] = [];
  mock.method(prisma.clinicAutomationsPeriod, "findFirst", async () => open);
  mock.method(prisma.clinicAutomationsPeriod, "create", async (a: { data: { startOn: Date; monthlyCents: number } }) => {
    created.push(a.data);
    open = { id: `ap-${created.length}`, clinicId: "clinic-1", endOn: null, ...a.data };
    return open;
  });
  mock.method(prisma.clinicAutomationsPeriod, "update", async (a: { data: unknown }) => {
    updated.push(a.data);
    return {};
  });
  mock.method(prisma.clinicAutomationsPeriod, "delete", async () => ({}));

  const on = await setAutomations({ clinicId: "clinic-1", enabled: true, monthlyCents: 30_000, startOn: "2026-12-10", actorId: "u", today: "2026-12-10" });
  assert.equal(on.action, "started");
  assert.equal((created[0] as { monthlyCents: number }).monthlyCents, 30_000);

  const change = await setAutomations({ clinicId: "clinic-1", enabled: true, monthlyCents: 25_000, startOn: null, actorId: "u", today: "2027-01-20" });
  assert.equal(change.action, "fee_changed");
  assert.equal(change.action === "fee_changed" && change.from, "2027-02-10", "the old fee runs through January");
  assert.equal((updated[0] as { endOn: Date }).endOn.toISOString().slice(0, 10), "2027-02-10");

  const off = await setAutomations({ clinicId: "clinic-1", enabled: false, monthlyCents: 0, startOn: null, actorId: "u", today: "2027-01-25" });
  assert.equal(off.action, "cancelled", "the new fee hadn't started, so it never happened");
});
