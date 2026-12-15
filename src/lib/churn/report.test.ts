import { test } from "node:test";
import assert from "node:assert/strict";
import { computeChurn, lastMonths, monthRange, monthlyCents, type ChurnInput } from "./report";

// The monthly churn report: one count per patient per month, under the
// request's reason, else "Failed card" for billing's auto_failed; a plan a
// request cancelled is never counted twice. Made-up rows.

const d = (s: string) => new Date(`${s}T12:00:00Z`);
const sub = (id: string, customerId: string, clinicId: string, over: Partial<ChurnInput["subscriptions"][number]> = {}) => ({
  id,
  customerId,
  clinicId,
  status: "active",
  cancelReason: null,
  cancelledAt: null,
  startOn: d("2026-09-01"),
  createdAt: d("2026-09-01"),
  amountCents: 25000,
  frequency: "monthly",
  ...over,
});

const input: ChurnInput = {
  clinics: [
    { id: "north", name: "North" },
    { id: "south", name: "South" },
  ],
  subscriptions: [
    sub("s1", "p1", "north", { status: "cancelled", cancelReason: "manual", cancelledAt: d("2026-11-05") }),
    sub("s2", "p2", "north", { status: "cancelled", cancelReason: "auto_failed", cancelledAt: d("2026-11-20") }),
    sub("s3", "p3", "north"),
    sub("s4", "p4", "north"),
    sub("s5", "p5", "south", { status: "cancelled", cancelReason: "manual", cancelledAt: d("2026-11-10") }),
    sub("s6", "p6", "south", { frequency: "yearly", amountCents: 120000, status: "cancelled", cancelReason: "auto_failed", cancelledAt: d("2026-12-02") }),
    // Started during November: not on a plan when it began.
    sub("s7", "p7", "south", { startOn: d("2026-11-15"), createdAt: d("2026-11-15") }),
  ],
  requests: [
    { customerId: "p1", clinicId: "north", reason: "push", decidedAt: d("2026-11-05"), cancelledPlans: ["subscription:s1"] },
    // Never had a plan (sold, no card): still a patient lost.
    { customerId: "p8", clinicId: "south", reason: "seven_day_clause", decidedAt: d("2026-11-25"), cancelledPlans: [] },
    { customerId: "p9", clinicId: "south", reason: "cancellation", decidedAt: d("2026-10-30"), cancelledPlans: [] },
  ],
};

test("months are UTC calendar months", () => {
  assert.deepEqual(monthRange("2026-11"), { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") });
  assert.equal(monthRange("2026-13"), null);
  assert.equal(monthRange("nope"), null);
  assert.deepEqual(lastMonths("2027-02", 4), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  assert.equal(monthlyCents(120000, "yearly"), 10000);
  assert.equal(monthlyCents(10000, "weekly"), 43333);
});

test("November: requests by reason, failed cards, no double counting, and the churn rate", () => {
  const r = computeChurn(input, "2026-11");
  const north = r.rows.find((x) => x.clinicId === "north")!;
  const south = r.rows.find((x) => x.clinicId === "south")!;

  assert.equal(north.byReason.push, 1, "the request counts, not its cancelled plan again");
  assert.equal(north.byReason.failed_card, 1);
  assert.equal(north.byReason.no_request, 0);
  assert.equal(north.churned, 2);
  assert.equal(north.activeAtStart, 4);
  assert.equal(north.ratePct, 50);
  assert.equal(north.lostMonthlyCents, 50000);

  assert.equal(south.byReason.seven_day_clause, 1);
  assert.equal(south.byReason.no_request, 1, "a manual cancel with no request");
  assert.equal(south.byReason.cancellation, 0, "decided in October");
  assert.equal(south.churned, 2);
  assert.equal(south.activeAtStart, 2, "p5 and p6; p7 started mid-month");

  assert.equal(r.total.churned, 4);
  assert.equal(r.total.activeAtStart, 6);
  assert.equal(r.total.ratePct, 66.7);
});

test("December: the yearly plan ending counts as a failed card at its monthly value", () => {
  const r = computeChurn(input, "2026-12");
  const south = r.rows.find((x) => x.clinicId === "south")!;
  assert.equal(south.byReason.failed_card, 1);
  assert.equal(south.lostMonthlyCents, 10000);
  assert.equal(r.total.churned, 1);
});
