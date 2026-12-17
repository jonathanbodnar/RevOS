import test from "node:test";
import assert from "node:assert/strict";
import { calcFee } from "./fees";
import {
  downPaymentEconomics,
  processingCostCents,
  netChargeAmountCents,
  recurringEconomics,
  resolvePeriod,
} from "./reporting";

test("report periods are Central months, whatever the server's time zone", () => {
  // 9 PM Central on Nov 30 is already Dec 1 in UTC: still November here.
  const lateNov30 = new Date("2026-12-01T03:00:00Z");
  const mtd = resolvePeriod("mtd", null, null, lateNov30);
  assert.equal(mtd.start?.toISOString(), "2026-11-01T05:00:00.000Z");
  assert.equal(mtd.label, "Month to date · Nov 2026");
  const last = resolvePeriod("last_month", null, null, lateNov30);
  assert.equal(last.start?.toISOString(), "2026-10-01T05:00:00.000Z");
  assert.equal(last.end?.toISOString(), "2026-11-01T04:59:59.999Z");
  assert.equal(last.label, "Oct 2026");
  // January: last month is December of the year before.
  const jan = resolvePeriod("last_month", null, null, new Date("2027-01-10T15:00:00Z"));
  assert.equal(jan.start?.toISOString(), "2026-12-01T06:00:00.000Z");
  assert.equal(jan.end?.toISOString(), "2027-01-01T05:59:59.999Z");
  assert.equal(resolvePeriod("ytd", null, null, lateNov30).start?.toISOString(), "2026-01-01T06:00:00.000Z");
  const range = resolvePeriod("range", "2026-12-01", "2026-12-15", lateNov30);
  assert.equal(range.start?.toISOString(), "2026-12-01T06:00:00.000Z");
  assert.equal(range.end?.toISOString(), "2026-12-16T05:59:59.999Z");
  assert.equal(range.label, "12/1/2026 – 12/15/2026");
  // A crafted range: out-of-bounds years and impossible days are ignored, not thrown on.
  const crafted = resolvePeriod("range", "0001-01-01", "275760-09-13", lateNov30);
  assert.deepEqual([crafted.start, crafted.end, crafted.label], [null, null, "… – …"]);
  assert.equal(resolvePeriod("range", "2026-02-30", "2101-01-01", lateNov30).start, null);
  assert.equal(resolvePeriod("range", "2100-12-31", null, lateNov30).start?.toISOString(), "2100-12-31T06:00:00.000Z");
});

test("refunds reduce a charge to the amount still collected", () => {
  assert.equal(netChargeAmountCents(10_000, 2_500), 7_500);
  assert.equal(netChargeAmountCents(10_000, 10_000), 0);
  assert.equal(netChargeAmountCents(10_000, 15_000), 0);
});

test("a fully refunded charge contributes no processing cost or revenue share", () => {
  assert.equal(processingCostCents(0), 0);
  const economics = recurringEconomics(0, {
    revosDownPaymentSharePct: 50,
    implementorFeeCents: 14_000,
    revosRecurringShareCents: 7_500,
  });
  assert.equal(economics.grossCents, 0);
  assert.equal(economics.revosShareCents, 0);
  assert.equal(economics.clinicShareCents, 0);
  assert.equal(economics.processingCostCents, 0);
});

test("the implementor commission comes out of the clinic's half: $1,500 → $610 due to the clinic", () => {
  const cfg = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };
  const eco = downPaymentEconomics(calcFee(150_000).totalCents, cfg, 14_000);
  assert.equal(eco.baseCents, 150_000);
  assert.equal(eco.revosShareCents, 75_000);
  assert.equal(eco.clinicShareCents, 75_000);
  assert.equal(eco.implementorCommissionCents, 14_000);
  assert.equal(eco.clinicDueCents, 61_000);
  assert.equal(eco.clinicProfitCents, 61_000);
  assert.equal(eco.revosProfitCents, 75_000, "RevOS keeps its whole half");
  // Clinic due + RevOS share + commission paid = the base.
  assert.equal(eco.clinicDueCents + eco.revosProfitCents + eco.implementorCommissionCents, eco.baseCents);
  const none = downPaymentEconomics(calcFee(150_000).totalCents, cfg, null);
  assert.equal(none.clinicDueCents, 75_000);
});
