import test from "node:test";
import assert from "node:assert/strict";
import { calcFee } from "./fees";
import {
  downPaymentEconomics,
  lunarpayCostCents,
  netChargeAmountCents,
  recurringEconomics,
} from "./reporting";

test("refunds reduce a charge to the amount still collected", () => {
  assert.equal(netChargeAmountCents(10_000, 2_500), 7_500);
  assert.equal(netChargeAmountCents(10_000, 10_000), 0);
  assert.equal(netChargeAmountCents(10_000, 15_000), 0);
});

test("a fully refunded charge contributes no LunarPay cost or revenue share", () => {
  assert.equal(lunarpayCostCents(0), 0);
  const economics = recurringEconomics(0, {
    revosDownPaymentSharePct: 50,
    implementorFeeCents: 14_000,
    revosRecurringShareCents: 7_500,
  });
  assert.equal(economics.grossCents, 0);
  assert.equal(economics.revosShareCents, 0);
  assert.equal(economics.clinicShareCents, 0);
  assert.equal(economics.lunarpayCostCents, 0);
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
