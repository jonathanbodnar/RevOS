import test from "node:test";
import assert from "node:assert/strict";
import { calcFee } from "../fees";
import {
  addMonthsToDay,
  automationsFeeDays,
  automationsLine,
  chargeLine,
  clinicBalance,
  outsideLine,
  payrollPeriodFor,
  periodBounds,
  refundLine,
  sumLines,
} from "./rules";

// The payout math with the plan's examples. Made-up ids only.

const cfg = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };
const commission = { implementorId: "imp-1", cents: 14_000 };
const at = new Date("2026-12-10T18:00:00Z");
const sale = (over: Partial<{ amountCents: number; refundedCents: number; description: string }> = {}) => ({
  id: "ch-1",
  customerId: "cust-1",
  amountCents: calcFee(150_000).totalCents, // $1,500 + 3.9% + $0.39 = $1,558.89
  refundedCents: 0,
  description: "Down payment",
  createdAt: at,
  ...over,
});

test("a $1,500 sale: $750 each, and the clinic is due $750 − $140 = $610", () => {
  const l = chargeLine(sale(), cfg, commission);
  assert.equal(l.grossCents, 155_889);
  assert.equal(l.baseCents, 150_000);
  assert.equal(l.clinicShareCents, 75_000);
  assert.equal(l.revosShareCents, 75_000);
  assert.equal(l.implementorFeeCents, 14_000);
  assert.equal(l.netCents, 61_000);
  assert.equal(l.implementorId, "imp-1");
  assert.equal(l.kind, "sale");
  assert.equal(l.lineKey, "charge:ch-1:0");
  // The base always splits into clinic due + RevOS share + commission.
  assert.equal(l.netCents + l.revosShareCents + l.implementorFeeCents, l.baseCents);
});

test("no implementor credited: the clinic is due its whole half", () => {
  const l = chargeLine(sale(), cfg, null);
  assert.equal(l.implementorFeeCents, 0);
  assert.equal(l.netCents, 75_000);
  assert.equal(l.implementorId, null);
});

test("a $250 renewal: the clinic is due $175 and no commission is taken", () => {
  const l = chargeLine(sale({ amountCents: calcFee(25_000).totalCents, description: "Subscription renewal" }), cfg, commission);
  assert.equal(l.kind, "renewal");
  assert.equal(l.baseCents, 25_000);
  assert.equal(l.clinicShareCents, 17_500);
  assert.equal(l.implementorFeeCents, 0);
  assert.equal(l.netCents, 17_500);
});

test("a $1,500 cash sale the clinic collected: it owes RevOS $750 + $140 = $890", () => {
  const l = outsideLine({ id: "op-1", customerId: "cust-1", amountCents: 150_000, collectedOn: at, method: "cash" }, cfg, commission);
  assert.equal(l.kind, "outside");
  assert.equal(l.method, "cash");
  assert.equal(l.lineKey, "outside:op-1");
  assert.equal(l.outsidePaymentId, "op-1");
  assert.equal(l.collectedByClinicCents, 150_000);
  assert.equal(l.revosShareCents, 75_000);
  assert.equal(l.netCents, -89_000);
  const cc = outsideLine({ id: "cc-1", customerId: "cust-1", amountCents: 150_000, collectedOn: at, method: "care_credit" }, cfg, null);
  assert.equal(cc.lineKey, "carecredit:cc-1");
  assert.equal(cc.careCreditId, "cc-1");
  assert.equal(cc.netCents, -75_000, "no implementor: just RevOS's half");
});

test("a refund after the sale was paid out takes back what it paid", () => {
  const full = refundLine(sale({ refundedCents: 155_889 }), cfg, commission, 0, at);
  assert.ok(full);
  assert.equal(full.kind, "refund");
  assert.equal(full.lineKey, "charge:ch-1:155889");
  assert.equal(full.netCents, -61_000, "the $610 comes back");
  assert.equal(full.implementorFeeCents, -14_000);
  assert.equal(refundLine(sale({ refundedCents: 0 }), cfg, commission, 0, at), null, "nothing changed");
  // A partial refund keeps the commission (money remains collected).
  const half = refundLine(sale({ refundedCents: 77_944 }), cfg, commission, 0, at);
  assert.ok(half);
  assert.equal(half.implementorFeeCents, 0);
  assert.ok(half.netCents < 0 && half.netCents > -61_000);
  assert.equal(chargeLine(sale({ refundedCents: 77_944 }), cfg, commission).netCents, 61_000 + half.netCents);
});

test("the Automations tier: $300 on the start day and the same day each month while it's on", () => {
  const p = { id: "ap-1", startOn: new Date("2026-12-10T00:00:00Z"), endOn: null, monthlyCents: 30_000 };
  assert.deepEqual(automationsFeeDays(p, "2027-03-09"), ["2026-12-10", "2027-01-10", "2027-02-10"]);
  assert.deepEqual(automationsFeeDays({ ...p, endOn: new Date("2027-02-10T00:00:00Z") }, "2027-03-09"), ["2026-12-10", "2027-01-10"], "turned off on the 10th: no fee that day");
  assert.deepEqual(automationsFeeDays(p, "2026-12-09"), [], "not started yet");
  assert.deepEqual(automationsFeeDays({ ...p, startOn: new Date("2027-01-31T00:00:00Z") }, "2027-04-30"), ["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
  const l = automationsLine(p, "2027-01-10");
  assert.equal(l.lineKey, "automations:ap-1:2027-01-10");
  assert.equal(l.deductionCents, 30_000);
  assert.equal(l.netCents, -30_000);
  assert.equal(addMonthsToDay("2027-01-31", 1), "2027-02-28");
});

test("the clinic balance: due on sales − commissions − owed on outside sales − Automations − payouts + invoice payments", () => {
  const lines = [
    chargeLine(sale(), cfg, commission), // +610
    chargeLine({ ...sale({ amountCents: calcFee(25_000).totalCents, description: "Subscription renewal" }), id: "ch-2" }, cfg, commission), // +175
    outsideLine({ id: "op-1", customerId: "cust-2", amountCents: 150_000, collectedOn: at, method: "cherry" }, cfg, commission), // −890
    automationsLine({ id: "ap-1", startOn: at, endOn: null, monthlyCents: 30_000 }, "2026-12-10"), // −300
  ];
  const b = clinicBalance(lines, 10_000, 5_000);
  assert.equal(b.collectedShareCents, 92_500);
  assert.equal(b.implementorFeesCents, 28_000);
  assert.equal(b.outsideOwedCents, 75_000);
  assert.equal(b.automationsCents, 30_000);
  assert.equal(b.balanceCents, 61_000 + 17_500 - 89_000 - 30_000 - 10_000 + 5_000);
  assert.equal(b.balanceCents, b.collectedShareCents - b.implementorFeesCents - b.outsideOwedCents - b.automationsCents - b.payoutsCents + b.invoicePaymentsCents);
  assert.equal(sumLines(lines).netCents, 61_000 + 17_500 - 89_000 - 30_000);
});

test("payroll periods: the 15th pays the 1st–14th, the 1st pays the 15th to month end", () => {
  assert.deepEqual(payrollPeriodFor("2026-12-16"), { payDate: "2026-12-15", first: "2026-12-01", last: "2026-12-14" });
  assert.deepEqual(payrollPeriodFor("2026-12-03"), { payDate: "2026-12-01", first: "2026-11-15", last: "2026-11-30" });
  assert.deepEqual(payrollPeriodFor("2027-01-05"), { payDate: "2027-01-01", first: "2026-12-15", last: "2026-12-31" });
  assert.deepEqual(payrollPeriodFor("2027-03-01"), { payDate: "2027-03-01", first: "2027-02-15", last: "2027-02-28" });
});

test("payout periods are Central days: an 8 PM Central renewal lands on its Central day", () => {
  const { from, to } = periodBounds("2026-12-01", "2026-12-15");
  assert.equal(from.toISOString(), "2026-12-01T06:00:00.000Z");
  assert.equal(to.toISOString(), "2026-12-16T06:00:00.000Z");
  const eightPmCentralDec15 = new Date("2026-12-16T02:00:00Z");
  assert.ok(eightPmCentralDec15 >= from && eightPmCentralDec15 < to);
});
