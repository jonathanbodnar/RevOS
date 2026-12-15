import test from "node:test";
import assert from "node:assert/strict";
import { calcFee } from "../fees";
import {
  addMonthsToDay,
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargeLine,
  clinicAt,
  clinicBalance,
  commissionLine,
  commissionMove,
  dayToDate,
  isAnchor,
  outsideLine,
  payrollPeriodFor,
  periodBounds,
  pickSaleAnchors,
  refundedBefore,
  refundLine,
  refundSteps,
  sumAmounts,
  sumLines,
  withTakeBack,
  type CommissionState,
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

test("a refund after the sale was paid out takes back the clinic's share; the commission only moves per patient", () => {
  const paid = chargeLine(sale(), cfg, commission); // what the run saved: $610
  const full = refundLine(sale({ refundedCents: 155_889 }), cfg, paid, at);
  assert.ok(full);
  assert.equal(full.kind, "refund");
  assert.equal(full.lineKey, "charge:ch-1:155889");
  assert.equal(full.netCents, -75_000, "the clinic's $750 share comes back");
  assert.equal(full.implementorFeeCents, 0, "a refund line never moves the commission by itself");
  // No sale money left: the run gives the commission back on that refund (what it took, not today's rate).
  const back = withTakeBack(full, { implementorId: "imp-1", cents: 10_000 });
  assert.equal(back.implementorFeeCents, -10_000);
  assert.equal(back.netCents, -65_000);
  assert.equal(withTakeBack(full, { implementorId: "imp-1", cents: 14_000 }).netCents, -61_000, "the $610 comes back");
  assert.equal(refundLine(sale({ refundedCents: 0 }), cfg, paid, at), null, "nothing changed");
  // A partial refund: the share moves, the commission stays.
  const half = refundLine(sale({ refundedCents: 77_944 }), cfg, paid, at);
  assert.ok(half);
  assert.equal(half.implementorFeeCents, 0);
  assert.equal(chargeLine(sale({ refundedCents: 77_944 }), cfg, commission).netCents, 61_000 + half.netCents);
  // A second refund counts from everything saved so far (sale + first refund).
  const rest = refundLine(sale({ refundedCents: 155_889 }), cfg, sumAmounts([paid, half]), at);
  assert.equal(rest?.netCents, -75_000 - half.netCents);
});

const state = (over: Partial<CommissionState> = {}): CommissionState => ({
  customerId: "cust-1",
  anchor: { customerId: "cust-1", source: "charge", id: "ch-1", at, collected: true, imported: false },
  implementor: commission,
  owed: commission,
  dockedCents: 0,
  dockedImplementorId: null,
  dockedClinicId: null,
  anchorPaidByClinicId: null,
  payrollPaid: false,
  commissionSeq: 0,
  ...over,
});

test("the commission per patient: docked once, kept while any sale money is left, given back by the clinic that took it", () => {
  assert.deepEqual(commissionMove(state(), "A", true), { kind: "dock", on: "anchor", implementorId: "imp-1", cents: 14_000 });
  assert.equal(commissionMove(state(), "A", false), null, "the first payment isn't on this run");
  // Already docked (a backdated Care Credit or a captured hold became the first payment): never again.
  assert.equal(commissionMove(state({ dockedCents: 14_000, dockedClinicId: "A" }), "A", true), null);
  // First installment refunded, the second still paid: it stays.
  assert.equal(commissionMove(state({ dockedCents: 14_000, dockedClinicId: "A", anchor: { customerId: "cust-1", source: "charge", id: "ch-2", at, collected: true, imported: false } }), "A", false), null);
  // Nothing left: back, by the clinic that took it, at what it took.
  const gone = state({ anchor: null, owed: null, dockedCents: 12_000, dockedClinicId: "A", dockedImplementorId: "imp-1" });
  assert.deepEqual(commissionMove(gone, "A", false), { kind: "take_back", implementorId: "imp-1", cents: 12_000 });
  assert.equal(commissionMove(gone, "B", false), null);
  // Credited after the run that paid the sale settled: that clinic's next run docks it on a line of its own.
  assert.deepEqual(commissionMove(state({ anchorPaidByClinicId: "A" }), "A", false), { kind: "dock", on: "own_line", implementorId: "imp-1", cents: 14_000 });
  assert.equal(commissionMove(state({ anchorPaidByClinicId: "A" }), "B", false), null);
  // Nobody credited, or the workbook settled it: nothing.
  assert.equal(commissionMove(state({ owed: null }), "A", true), null);
  const line = commissionLine("cust-1", { kind: "dock", on: "own_line", implementorId: "imp-1", cents: 14_000 }, at, 2);
  assert.deepEqual([line.lineKey, line.kind, line.implementorFeeCents, line.netCents], ["commission:cust-1:2", "commission", 14_000, -14_000]);
});

test("a payment belongs to the clinic the patient was at when they paid", () => {
  const moves = [{ at: new Date("2026-12-10T00:00:00Z"), fromClinicId: "A", toClinicId: "B" }, { at: new Date("2027-01-10T00:00:00Z"), fromClinicId: "B", toClinicId: "C" }];
  assert.equal(clinicAt(moves, new Date("2026-12-03T00:00:00Z"), "C"), "A");
  assert.equal(clinicAt(moves, new Date("2026-12-20T00:00:00Z"), "C"), "B");
  assert.equal(clinicAt(moves, new Date("2027-01-20T00:00:00Z"), "C"), "C");
  assert.equal(clinicAt(undefined, at, "A"), "A");
});

// ── One commission per sale, never per payment (the review's numbers) ──────

const charge = (id: string, cents: number, when: string, description = "Down payment") => ({
  id, customerId: "cust-1", amountCents: calcFee(cents).totalCents, refundedCents: 0, description, createdAt: new Date(when),
});
function runLines(charges: ReturnType<typeof charge>[], extra: { id: string; at: string; cents: number }[] = []) {
  const anchors = pickSaleAnchors([
    ...charges.map((c) => ({ customerId: c.customerId, source: "charge" as const, id: c.id, at: c.createdAt, collected: true })),
    ...extra.map((e) => ({ customerId: "cust-1", source: "carecredit" as const, id: e.id, at: new Date(e.at), collected: true })),
  ]);
  return [
    ...charges.map((c) => chargeLine(c, cfg, isAnchor(anchors, c.customerId, "charge", c.id) ? commission : null)),
    ...extra.map((e) => outsideLine({ id: e.id, customerId: "cust-1", amountCents: e.cents, collectedOn: new Date(e.at), method: "care_credit" }, cfg, isAnchor(anchors, "cust-1", "carecredit", e.id) ? commission : null)),
  ];
}

test("$1,500 paid at once: clinic $610, implementor $140", () => {
  const t = sumLines(runLines([charge("a", 150_000, "2026-12-01T18:00:00Z")]));
  assert.equal(t.netCents, 61_000);
  assert.equal(t.implementorFeeCents, 14_000);
});

test("3 × $500 installments: the clinic gets $750 − $140 = $610 across them, the implementor $140 once", () => {
  const lines = runLines([
    charge("i1", 50_000, "2026-12-01T18:00:00Z"),
    charge("i2", 50_000, "2027-01-01T18:00:00Z", "Installment payment"),
    charge("i3", 50_000, "2027-02-01T18:00:00Z", "Installment payment"),
  ]);
  assert.deepEqual(lines.map((l) => l.implementorFeeCents), [14_000, 0, 0], "only the first payment carries it");
  assert.equal(sumLines(lines).netCents, 61_000);
  assert.equal(sumLines(lines).implementorFeeCents, 14_000);
});

test("6 × $250 installments: the same $610 and one $140", () => {
  const lines = runLines(Array.from({ length: 6 }, (_, i) => charge(`p${i}`, 25_000, `2026-${String(7 + i).padStart(2, "0")}-01T18:00:00Z`, i ? "Installment payment" : "Down payment")));
  assert.equal(sumLines(lines).netCents, 61_000);
  assert.equal(sumLines(lines).implementorFeeCents, 14_000);
});

test("a sale paid partly by card and partly by Care Credit is docked once", () => {
  const lines = runLines([charge("card", 50_000, "2026-12-01T16:00:00Z")], [{ id: "cc", at: "2026-12-01T18:00:00Z", cents: 100_000 }]);
  assert.equal(sumLines(lines).implementorFeeCents, 14_000);
  assert.deepEqual(lines.map((l) => l.implementorFeeCents), [14_000, 0]);
  // $250 + $500 clinic share − $140 − the $1,000 the clinic holds.
  assert.equal(sumLines(lines).netCents, 25_000 + 50_000 - 14_000 - 100_000);
});

test("the sale anchor: earliest payment still collected; a fully refunded one passes it on", () => {
  const p = (id: string, at: string, collected = true, source: "charge" | "carecredit" | "outside" = "charge") => ({ customerId: "c", source, id, at: new Date(at), collected });
  assert.equal(pickSaleAnchors([p("b", "2026-12-02"), p("a", "2026-12-01")]).get("c")?.id, "a");
  assert.equal(pickSaleAnchors([p("a", "2026-12-01", false), p("b", "2026-12-02")]).get("c")?.id, "b");
  assert.equal(pickSaleAnchors([p("x", "2026-11-30", true, "carecredit"), p("a", "2026-12-01")]).get("c")?.source, "carecredit");
  assert.equal(pickSaleAnchors([p("a", "2026-12-01", false)]).size, 0);
});

test("month edges: a date-only value on Dec 1 is Dec 1 in Central, inside December", () => {
  const dec1 = dayToDate("2026-12-01");
  assert.equal(dec1.toISOString(), "2026-12-01T12:00:00.000Z");
  assert.equal(centralDay(dec1), "2026-12-01");
  const dec = periodBounds("2026-12-01", "2026-12-31");
  const nov = periodBounds("2026-11-01", "2026-11-30");
  assert.ok(dec1 >= dec.from && dec1 < dec.to, "a payout or invoice payment on Dec 1 counts in December");
  assert.ok(!(dec1 >= nov.from && dec1 < nov.to), "not in November");
  const fee = automationsLine({ id: "ap", startOn: dayToDate("2026-11-01"), endOn: null, monthlyCents: 30_000 }, "2026-12-01");
  assert.equal(centralDay(fee.occurredOn), "2026-12-01");
  assert.ok(fee.occurredOn >= dec.from && fee.occurredOn < dec.to);
  assert.deepEqual(automationsFeeDays({ startOn: dayToDate("2026-11-01"), endOn: null }, "2026-12-01"), ["2026-11-01", "2026-12-01"]);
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

test("refunds land in the month they were made: one step per logged refund, the rest at the charge", () => {
  const ch = { refundedCents: 100_000, createdAt: new Date("2026-11-05T18:00:00Z") };
  const steps = refundSteps(ch, [
    { at: new Date("2027-01-03T15:00:00Z"), totalRefundedCents: 60_000, refundedAmount: 30_000 },
    { at: new Date("2026-12-10T15:00:00Z"), totalRefundedCents: 30_000, refundedAmount: 30_000 },
  ]);
  assert.deepEqual(steps.map((s) => [s.from, s.to, s.at.toISOString().slice(0, 10)]), [
    [0, 40_000, "2026-11-05"], // nothing explains it: no date of its own
    [40_000, 70_000, "2026-12-10"],
    [70_000, 100_000, "2027-01-03"],
  ]);
  // As of a run's last day: later refunds are the next run's.
  assert.equal(refundedBefore(steps, new Date("2026-12-01T06:00:00Z")), 40_000);
  assert.equal(refundedBefore(steps, new Date("2027-01-01T06:00:00Z")), 70_000);
  assert.equal(refundedBefore(steps, new Date("2027-02-01T06:00:00Z")), 100_000);
});
