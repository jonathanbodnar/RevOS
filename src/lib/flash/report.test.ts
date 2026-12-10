import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addTotals,
  cleanFirstName,
  cleanInitial,
  closeTone,
  consultName,
  flashCsvRows,
  flashSlackText,
  flashTotals,
  formatRatio,
  rmrStartDay,
  submitProblems,
  summarizeByMonth,
  timeLabel,
} from "./report";
import { flashLeadUpdate } from "./lead-sync";
import { normalizeRow, revosPaymentsByCustomer, withRevosPayment } from "./server";
import { calcFee } from "../fees";

const row = (status: string | null, cents: number | null = null, method: string | null = null, rpaFiled = false) => ({
  status,
  downPaymentCents: cents,
  method,
  rpaFiled,
});

test("totals follow the paper: consults are every result, close ratio = sold ÷ consults", () => {
  const t = flashTotals([
    row("sold", 150000, "revos", true),
    row("sold", 100000, "care_credit"),
    row("sold", 50000, "cash", true),
    row("not_sold"),
    row("nq"),
    row("push"),
    row(null),
  ]);
  assert.equal(t.consults, 6);
  assert.equal(t.sold, 3);
  assert.equal(t.notSold, 1);
  assert.equal(t.nq, 1);
  assert.equal(t.push, 1);
  assert.equal(t.open, 1, "a row with no result isn't a consult yet");
  assert.equal(t.closeRatio, 0.5);
  assert.equal(t.downPaymentCents, 300000);
  assert.equal(t.byMethod.revos, 150000);
  assert.equal(t.byMethod.care_credit, 100000);
  assert.equal(t.byMethod.cash, 50000);
  assert.equal(t.rpaMissing, 1);
});

test("payment fields on rows that aren't Sold don't count", () => {
  const t = flashTotals([row("not_sold", 99900, "revos"), row("sold", 10000, "cherry", true)]);
  assert.equal(t.downPaymentCents, 10000);
  assert.equal(t.byMethod.revos, 0);
});

test("no consults: no close ratio", () => {
  const t = flashTotals([row(null), row(null)]);
  assert.equal(t.consults, 0);
  assert.equal(t.closeRatio, null);
  assert.equal(formatRatio(t.closeRatio), "—");
  assert.equal(closeTone(t.closeRatio), "none");
});

test("close ratio colors: 75%+ green, 50% or less red, amber between", () => {
  assert.equal(closeTone(1), "good");
  assert.equal(closeTone(0.75), "good");
  assert.equal(closeTone(0.74), "warn");
  assert.equal(closeTone(0.51), "warn");
  assert.equal(closeTone(0.5), "bad");
  assert.equal(closeTone(0), "bad");
  assert.equal(formatRatio(2 / 3), "67%");
});

test("adding totals recomputes the ratio from the sums", () => {
  const a = flashTotals([row("sold", 100, "revos"), row("not_sold")]);
  const b = flashTotals([row("sold", 200, "cash"), row("sold", 300, "cash"), row("push")]);
  const s = addTotals(a, b);
  assert.equal(s.consults, 5);
  assert.equal(s.sold, 3);
  assert.equal(s.closeRatio, 0.6);
  assert.equal(s.byMethod.cash, 500);
  assert.equal(s.downPaymentCents, 600);
});

test("RMR starts 30 days after the down payment", () => {
  assert.equal(rmrStartDay("2026-12-03"), "2027-01-02");
  assert.equal(rmrStartDay("2026-02-10"), "2026-03-12");
});

test("names are stored as first name + last initial only", () => {
  assert.equal(cleanFirstName("  Mary   Ann "), "Mary Ann");
  assert.equal(cleanFirstName("x".repeat(60)).length, 40);
  assert.equal(cleanInitial("smith"), "S");
  assert.equal(cleanInitial(" 'o'Neil"), "O");
  assert.equal(cleanInitial(""), "");
  assert.equal(consultName({ firstName: "Jane", lastInitial: "D" }), "Jane D.");
  assert.equal(timeLabel("14:30"), "2:30 PM");
  assert.equal(timeLabel("00:05"), "12:05 AM");
  assert.equal(timeLabel(null), "");
});

test("a saved row keeps payment fields only when Sold", () => {
  const base = {
    id: "row-00000001",
    leadId: null,
    customerId: null,
    firstName: " Jane ",
    lastInitial: "doe",
    time: "25:00",
    downPaymentDay: null,
    methodOther: "  ",
    rpaFiled: true,
  };
  const notSold = normalizeRow({ ...base, status: "not_sold", downPaymentCents: 5000, method: "revos" }, "2026-12-03");
  assert.equal(notSold.firstName, "Jane");
  assert.equal(notSold.lastInitial, "D");
  assert.equal(notSold.time, null, "not a real time");
  assert.equal(notSold.downPaymentCents, null);
  assert.equal(notSold.method, null);
  assert.equal(notSold.rpaFiled, false);
  const sold = normalizeRow({ ...base, status: "sold", downPaymentCents: 5000, method: "other" }, "2026-12-03");
  assert.equal(sold.downPaymentCents, 5000);
  assert.equal(sold.downPaymentDay, "2026-12-03", "the date defaults to the report's day");
  assert.equal(sold.methodOther, null);
  assert.equal(sold.rpaFiled, true);
});

test("submit needs a first name on every row, and amount + method on Sold rows", () => {
  const p = submitProblems([
    { firstName: "Jane", lastInitial: "D", status: "sold", downPaymentCents: null, method: null },
    { firstName: "", lastInitial: "", status: "nq", downPaymentCents: null, method: null },
    { firstName: "Ann", lastInitial: "B", status: "sold", downPaymentCents: 0, method: "other", methodOther: "" },
    { firstName: "Bo", lastInitial: "C", status: "sold", downPaymentCents: 50000, method: "cash" },
  ]);
  assert.deepEqual(p, [
    "Jane D.: add the down payment.",
    "Jane D.: pick how the down payment was paid.",
    "Consult 2: add the first name.",
    'Ann B.: say what "Other" payment it was.',
  ]);
});

test("the Slack post carries counts and money, never a patient's name or the notes", () => {
  const consults = [
    { firstName: "Jane", lastInitial: "Q", ...row("sold", 150000, "revos", true) },
    { firstName: "Bartholomew", lastInitial: "Z", ...row("sold", 100000, "care_credit", false) },
    { firstName: "Xiomara", lastInitial: "K", ...row("not_sold") },
    { firstName: "Quentin", lastInitial: "W", ...row("push") },
  ];
  const text = flashSlackText({
    clinicName: "Youthful <Magnolia>",
    implementorName: "Lisa Implementor",
    day: "2026-12-03",
    totals: flashTotals(consults),
    url: "https://revosportal.com/admin/flash-reports/r1",
    corrected: true,
  });
  for (const c of consults) {
    assert.ok(!text.includes(c.firstName), `name ${c.firstName} leaked`);
    assert.ok(!text.includes(`${c.lastInitial}.`), `initial ${c.lastInitial} leaked`);
  }
  assert.match(text, /Daily flash \(corrected\) · Youthful &lt;Magnolia&gt; · Thu, Dec 3/);
  assert.match(text, /Implementor: Lisa Implementor/);
  assert.match(text, /Consults: 4 · Sold 2 · Not sold 1 · NQ 0 · Push 1/);
  assert.match(text, /Close ratio: 50% \(goal 75%\+\)/);
  assert.match(text, /Down payments: \$2,500\.00 \(RevOS \$1,500\.00 · Care Credit \$1,000\.00\)/);
  assert.match(text, /Signed RPA not filed yet: 1/);
  assert.match(text, /<https:\/\/revosportal\.com\/admin\/flash-reports\/r1\|Open the report in RevOS>/);
});

test("CSV rows: first name + last initial, money in dollars, RMR start for Sold rows", () => {
  const [sold, push] = flashCsvRows([
    {
      day: "2026-12-03",
      clinicName: "A",
      implementorName: "Lisa",
      filledBy: "Lisa",
      submitted: true,
      firstName: "Jane",
      lastInitial: "D",
      time: "09:30",
      status: "sold",
      downPaymentCents: 150000,
      downPaymentDay: null,
      method: "other",
      methodOther: "Sunbit",
      rpaFiled: true,
    },
    {
      day: "2026-12-03",
      clinicName: "A",
      implementorName: "Lisa",
      filledBy: "Lisa",
      submitted: true,
      firstName: "Bo",
      lastInitial: "C",
      time: null,
      status: "push",
      downPaymentCents: 999,
      downPaymentDay: null,
      method: "revos",
      methodOther: null,
      rpaFiled: false,
    },
  ]);
  assert.deepEqual(sold, ["2026-12-03", "A", "Lisa", "Lisa", "yes", "Jane", "D", "09:30", "Sold", "1500.00", "2026-12-03", "Other: Sunbit", "yes", "250.00", "2027-01-02"]);
  assert.deepEqual(push, ["2026-12-03", "A", "Lisa", "Lisa", "yes", "Bo", "C", "", "Push", "", "", "", "", "", ""]);
});

test("monthly summary adds up per month and key, newest month first", () => {
  const t = (s: string[]) => flashTotals(s.map((x) => row(x, x === "sold" ? 1000 : null, x === "sold" ? "revos" : null)));
  const rows = summarizeByMonth([
    { day: "2026-11-30", key: "i1", name: "Lisa", totals: t(["sold", "not_sold"]) },
    { day: "2026-12-01", key: "i1", name: "Lisa", totals: t(["sold"]) },
    { day: "2026-12-02", key: "i1", name: "Lisa", totals: t(["sold", "sold", "nq", "push"]) },
    { day: "2026-12-02", key: "i2", name: "Ann", totals: t(["not_sold"]) },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.month, r.name, r.reports, r.totals.consults, r.totals.sold, r.totals.byMethod.revos]),
    [
      ["2026-12", "Ann", 1, 1, 0, 0],
      ["2026-12", "Lisa", 2, 5, 3, 3000],
      ["2026-11", "Lisa", 1, 2, 1, 1000],
    ],
  );
});

test("RevOS payments: successful non-renewal charges, net of refunds, base after the card fee", () => {
  const gross = calcFee(150000).totalCents;
  const pay = revosPaymentsByCustomer([
    { customerId: "c1", amountCents: gross, refundedCents: 0, status: "paid", description: "Down payment" },
    { customerId: "c1", amountCents: 26014, refundedCents: 0, status: "paid", description: "Subscription renewal" },
    { customerId: "c2", amountCents: 50000, refundedCents: 0, status: "failed", description: null },
    { customerId: "c3", amountCents: 50000, refundedCents: 50000, status: "paid", description: null },
    { customerId: "c4", amountCents: calcFee(20000).totalCents, refundedCents: 0, status: "pending", description: null },
  ]);
  assert.deepEqual(pay.get("c1"), { chargedCents: gross, downPaymentCents: 150000, charges: 1 });
  assert.equal(pay.has("c2"), false, "declined");
  assert.equal(pay.has("c3"), false, "fully refunded");
  assert.equal(pay.get("c4")?.downPaymentCents, 20000, "ACH still settling counts");

  const base = {
    id: "x0000001",
    leadId: "l1",
    customerId: "c1",
    firstName: "Jane",
    lastInitial: "D",
    time: "10:00",
    status: null,
    downPaymentCents: null,
    downPaymentDay: null,
    method: null,
    methodOther: null,
    rpaFiled: false,
    fromCallCenter: true,
  };
  const filled = withRevosPayment(base, pay, "2026-12-03");
  assert.equal(filled.prefilledPayment, true);
  assert.equal(filled.downPaymentCents, 150000);
  assert.equal(filled.method, "revos");
  assert.equal(filled.downPaymentDay, "2026-12-03");
  // An amount already typed in is never overwritten.
  const typed = withRevosPayment({ ...base, status: "sold", downPaymentCents: 100000, method: "cash" }, pay, "2026-12-03");
  assert.equal(typed.prefilledPayment, false);
  assert.equal(typed.downPaymentCents, 100000);
  assert.equal(typed.method, "cash");
  assert.ok(typed.revos, "the hint still shows");
  // No patient match: nothing.
  assert.equal(withRevosPayment({ ...base, customerId: null }, pay, "2026-12-03").revos, null);
});

test("call center updates: Sold/Not sold → showed, NQ → not qualified, Push → rebook next work day", () => {
  const day = "2026-12-04"; // a Friday
  const dayEnd = new Date("2026-12-05T06:00:00Z");
  const workDays = [1, 2, 3, 4, 5];
  const booked = { stage: "booked", apptAt: new Date("2026-12-04T16:00:00Z"), customerId: null };

  const sold = flashLeadUpdate({ status: "sold", lead: booked, customerId: "c1", day, dayEnd, workDays });
  assert.equal(sold.outcome, "flash_sold");
  assert.equal(sold.patch?.stage, "showed");
  assert.equal(sold.patch?.customerId, "c1", "Sold links the patient");
  assert.equal(sold.patch?.nextDueDay, null);

  const notSold = flashLeadUpdate({ status: "not_sold", lead: booked, customerId: "c1", day, dayEnd, workDays });
  assert.equal(notSold.patch?.stage, "showed");
  assert.equal(notSold.patch?.customerId, undefined, "only Sold links the patient");

  const linked = flashLeadUpdate({ status: "sold", lead: { ...booked, customerId: "c0" }, customerId: "c1", day, dayEnd, workDays });
  assert.equal(linked.patch?.customerId, undefined, "an existing link is kept");

  const nq = flashLeadUpdate({ status: "nq", lead: booked, customerId: null, day, dayEnd, workDays });
  assert.equal(nq.outcome, "flash_nq");
  assert.equal(nq.patch?.stage, "dnq");

  const push = flashLeadUpdate({ status: "push", lead: booked, customerId: null, day, dayEnd, workDays });
  assert.equal(push.outcome, "flash_push");
  assert.equal(push.patch?.stage, "resched");
  assert.equal(push.patch?.nextDueDay, "2026-12-07", "Friday's push is on Monday's rebook list");
  assert.equal(push.patch?.apptAt, null);
  assert.equal(push.patch?.attempts, 0);

  const rebooked = flashLeadUpdate({
    status: "push",
    lead: { ...booked, apptAt: new Date("2026-12-10T16:00:00Z") },
    customerId: null,
    day,
    dayEnd,
    workDays,
  });
  assert.equal(rebooked.patch, null, "already booked again for a later day");
  assert.equal(rebooked.skipped, "rebooked_later");

  const dnc = flashLeadUpdate({ status: "sold", lead: { ...booked, stage: "dnc" }, customerId: "c1", day, dayEnd, workDays });
  assert.equal(dnc.patch, null, "do-not-call stays do-not-call");
  assert.equal(dnc.outcome, "flash_sold");
});
