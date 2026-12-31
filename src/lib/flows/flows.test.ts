/**
 * The automated flows (src/lib/flows/) against an in-memory database and a
 * fake Telnyx: wording and its checks, timing rules, consent gating, the
 * never-twice keys, card requests, the no-show fee's approval, win-back and
 * the unanswered-text check. Made-up clinics and 555-01xx numbers only.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { prisma } from "../prisma";
import { decryptField, encryptField } from "../encryption";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { payments, PaymentError } from "../payments";
import { processQueue, queueText, setTextingDeps } from "../texting/send";
import { consentBlock, reminderDue } from "../texting/schedule";
import { textProblems } from "../texting/messages";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, TEMPLATE_KIND, renderTemplate, templateProblems, previewTemplate } from "./templates";
import { cardDaysProblem, resolveFlowSettings, FLOW_DEFAULTS } from "./settings";
import { dueStep, feeKind, oneBusinessDayAfter, preChargeDue, winBackTimes, money } from "./rules";
import { afterCardSaved, billingRunTexts, paymentTexts, runPreChargeNotices } from "./billing-texts";
import { pushList, runCardRequests } from "./push";
import { decideFee, feeAfterDesk, feeReference, STUCK_CHARGING_MS } from "./noshow";
import { runWinBack, scheduleEndedAt } from "./winback";
import { afterResponse } from "./send";
import { optIn, optOut, recordAccountConsent, recordVerbalConsent } from "../texting/consent";
import { flowChecks } from "../anomalies/flows";

process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
process.env.NEXT_PUBLIC_APP_URL = "https://revosportal.test";

const MODELS = [
  "smsMessage", "smsConsent", "callCenterSettings", "auditLog", "lead", "leadActivity", "clinic", "clinicPhoneNumber", "callRules",
  "clinicFlowSettings", "flowEvent", "flowEnrollment", "noShowFee", "customer", "subscription", "paymentSchedule", "paymentMethod",
  "charge", "checkoutSession", "flashConsult", "flashReport", "dispute",
];
const FROM = "+12145550100";
const PAT = "2145550123";
const DAY = 86_400_000;

let clock: Date;
let sent: { to: string; text: string }[];
let db: MemoryDb;
let restorePrisma: () => void;
let restoreDeps: () => void;

beforeEach(() => {
  // Tuesday Dec 8, 2026, 11 AM Central.
  clock = new Date("2026-12-08T17:00:00Z");
  sent = [];
  restorePrisma = isolatePrisma();
  restoreDeps = setTextingDeps({
    now: () => clock,
    send: async (i) => {
      sent.push({ to: i.to, text: i.text });
      return { id: `msg-${sent.length}` };
    },
  });
  db = memoryDb(MODELS, {
    now: () => clock,
    seed: {
      clinic: [{ id: "clinic-a", name: "Oak Clinic", address: "100 Main St", city: "Dallas", state: "TX", zip: "75201", phone: "2145550111" }],
      clinicPhoneNumber: [{ id: "num-a", clinicId: "clinic-a", e164: FROM, isDefault: true }],
      callRules: [{ clinicId: "clinic-a", timezone: "America/Chicago" }],
      callCenterSettings: [{ id: "default", smsEnabled: true, marketingEnabled: true, accountTextsEnabled: true, smsFromNumber: FROM, telnyxMessagingProfileId: "mp-1" }],
      customer: [{ id: "cust-1", clinicId: "clinic-a", firstName: "Pat", lastName: "Doe", phone: PAT, email: "pat@example.com" }],
    },
  });
  mock.method(console, "error", () => {});
});
afterEach(() => {
  mock.restoreAll();
  restoreDeps();
  restorePrisma();
});

const consent = (o: Record<string, unknown>) =>
  db.tables.smsConsent.push({ phone: PAT, appointments: false, marketing: false, billing: false, source: "web:/pay", optedOutAt: null, updatedAt: clock, ...o });
const outTexts = () => db.tables.smsMessage.filter((m) => m.direction === "out");
const events = (flow?: string) => db.tables.flowEvent.filter((e) => !flow || e.flow === flow);
const later = (ms: number) => (clock = new Date(clock.getTime() + ms));

// ─────────────────────────────────────────────────────────────── wording

test("every default text passes the checks, and a clinic's wording is checked before it saves", () => {
  for (const k of TEMPLATE_KEYS) {
    assert.deepEqual(templateProblems(k, DEFAULT_TEMPLATES[k]), [], k);
    const p = previewTemplate(k, DEFAULT_TEMPLATES[k]);
    assert.deepEqual(textProblems(p.text, TEMPLATE_KIND[k]), [], `${k}: ${p.text}`);
  }
  assert.match(renderTemplate(DEFAULT_TEMPLATES.welcome, { firstName: "", clinic: "Oak Clinic", supportPhone: "(214) 905-5080" }), /^Premier Wellness: Hi there, welcome!/);
  // A very long clinic name is shortened so the text still fits.
  const long = renderTemplate(DEFAULT_TEMPLATES.welcome, { firstName: "Pat", clinic: "x".repeat(200), supportPhone: "(214) 905-5080" });
  assert.ok(long.length <= 320, String(long.length));

  const problems = (k: (typeof TEMPLATE_KEYS)[number], body: string) => templateProblems(k, body).join(" | ");
  assert.match(problems("welcome", "Hi {{firstName}}! Reply STOP to opt out."), /Start with "Premier Wellness:"/);
  assert.match(problems("welcome", "Premier Wellness: Hi {{firstName}}!"), /End with "Reply STOP to opt out."/);
  assert.match(problems("welcome", "Premier Wellness: Hi {{name}}! Reply STOP to opt out."), /\{\{name\}\} isn't available/);
  assert.match(problems("card_request", "Premier Wellness: Add a card please. Reply STOP to opt out."), /Include \{\{link\}\}/);
  assert.match(problems("welcome", "Premier Wellness: Visit www.example.com now. Reply STOP to opt out."), /has a link/);
  assert.match(problems("winback", "Premier Wellness: Ask about semaglutide! Reply STOP to opt out."), /drug/);
  assert.match(problems("receipt", `Premier Wellness: ${"a".repeat(300)} {{amount}}. Reply STOP to opt out.`), /Too long/);
});

test("settings: defaults fill every gap; card request days must go up", () => {
  const s = resolveFlowSettings(null);
  assert.equal(s.preChargeDays, 3);
  assert.deepEqual(s.cardRequestDays, [0, 2, 5, 10]);
  assert.equal(s.noShowFeeCents, 10000);
  assert.equal(s.lateCancelHours, 24);
  assert.equal(s.winBackDays, 30);
  assert.equal(s.templates.welcome, DEFAULT_TEMPLATES.welcome);
  const custom = resolveFlowSettings({ preChargeDays: 5, pausedFlows: ["winback", "bogus"], templatesJson: JSON.stringify({ receipt: "Premier Wellness: x {{amount}}. Reply STOP to opt out." }) });
  assert.equal(custom.preChargeDays, 5);
  assert.deepEqual(custom.paused, ["winback"]);
  assert.equal(custom.templates.receipt, "Premier Wellness: x {{amount}}. Reply STOP to opt out.");
  assert.deepEqual(Object.keys(custom.customTemplates), ["receipt"]);
  assert.equal(cardDaysProblem([0, 2, 5, 10]), null);
  assert.ok(cardDaysProblem([0, 5, 2]));
  assert.equal(FLOW_DEFAULTS.winBackSecondDays, 30);
});

// ─────────────────────────────────────────────────────────────── timing

test("timing rules: renewal notice window, one card request per run, late cancels, business days", () => {
  const due = new Date("2026-12-11T00:00:00Z");
  assert.equal(preChargeDue({ nextPaymentOn: due, now: new Date("2026-12-07T23:00:00Z"), days: 3 }), false);
  assert.equal(preChargeDue({ nextPaymentOn: due, now: new Date("2026-12-08T00:00:00Z"), days: 3 }), true);
  assert.equal(preChargeDue({ nextPaymentOn: due, now: due, days: 3 }), false, "not once it's due");

  const start = new Date("2026-12-01T12:00:00Z");
  const days = [0, 2, 5, 10];
  assert.deepEqual(dueStep({ startedAt: start, days, step: 0, now: start }), { send: true, nextStep: 1, nextAt: new Date(start.getTime() + 2 * DAY) });
  assert.equal(dueStep({ startedAt: start, days, step: 1, now: new Date(start.getTime() + DAY) }).send, false);
  // Late by days: one text, and the overdue steps are skipped (never a burst).
  assert.deepEqual(dueStep({ startedAt: start, days, step: 1, now: new Date(start.getTime() + 6 * DAY) }), { send: true, nextStep: 3, nextAt: new Date(start.getTime() + 10 * DAY) });
  assert.deepEqual(dueStep({ startedAt: start, days, step: 3, now: new Date(start.getTime() + 11 * DAY) }), { send: true, nextStep: 4, nextAt: null });

  const appt = new Date("2026-12-10T20:00:00Z");
  assert.equal(feeKind({ action: "noshow", apptAt: appt, at: new Date("2026-12-10T22:00:00Z"), hours: 24 }), "no_show");
  assert.equal(feeKind({ action: "cancel", apptAt: appt, at: new Date("2026-12-10T08:00:00Z"), hours: 24 }), "late_cancel");
  assert.equal(feeKind({ action: "cancel", apptAt: appt, at: new Date("2026-12-08T08:00:00Z"), hours: 24 }), null);
  assert.equal(feeKind({ action: "noshow", apptAt: null, at: appt, hours: 24 }), null);

  // Friday 10 AM Central → Monday 10 AM; Wednesday → Thursday.
  assert.equal(oneBusinessDayAfter(new Date("2026-12-11T16:00:00Z"), "America/Chicago").toISOString(), "2026-12-14T16:00:00.000Z");
  assert.equal(oneBusinessDayAfter(new Date("2026-12-09T16:00:00Z"), "America/Chicago").toISOString(), "2026-12-10T16:00:00.000Z");
  const [first, second] = winBackTimes(new Date("2026-11-01T00:00:00Z"), 30, 30);
  assert.equal(first.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(second.toISOString(), "2026-12-31T00:00:00.000Z");
  assert.equal(money(26014), "$260.14");
  assert.equal(money(123456), "$1,234.56");
});

test("account texts need account-text consent; a clinic's reminder timing moves the reminders", () => {
  assert.equal(consentBlock("billing", "receipt", null, true), "no_consent");
  assert.equal(consentBlock("billing", "receipt", { appointments: true, marketing: true, optedOutAt: null }, true), "no_consent");
  assert.equal(consentBlock("billing", "receipt", { appointments: false, marketing: false, billing: true, optedOutAt: null }, true), null);
  assert.equal(consentBlock("billing", "receipt", { appointments: false, marketing: false, billing: true, optedOutAt: new Date() }, true), "opted_out");

  // Appointment Friday Dec 11, 2 PM Central; first reminder 3 days before, from 9 AM.
  const apptAt = new Date("2026-12-11T20:00:00Z");
  const timing = { daysBefore: 3, minute: 9 * 60, dayOfMinute: 8 * 60 };
  assert.equal(reminderDue({ now: new Date("2026-12-08T15:30:00Z"), apptAt, tz: "America/Chicago", bookedAt: null, timing }), "appt_d2");
  assert.equal(reminderDue({ now: new Date("2026-12-08T15:30:00Z"), apptAt, tz: "America/Chicago", bookedAt: null }), null, "the default waits for 2 days before");
  assert.equal(reminderDue({ now: new Date("2026-12-09T16:30:00Z"), apptAt, tz: "America/Chicago", bookedAt: null }), "appt_d2");
});

// ─────────────────────────────────────────────────────────────── payments

test("the welcome goes once, at the first sale, in place of that receipt; later payments get receipts", async () => {
  consent({ billing: true });
  const first = await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-1", amountCents: 150000, at: clock });
  assert.equal(first?.welcome?.status, "sent");
  assert.equal(first?.receipt, undefined);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^Premier Wellness: Hi Pat, welcome! We're the billing partner for Oak Clinic\. We take care of your payments/);
  assert.equal(outTexts()[0].customerId, "cust-1", "on the patient's profile");
  assert.equal(outTexts()[0].purpose, "billing");
  // The same payment's hook again: nothing more.
  await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-1", amountCents: 150000, at: clock });
  assert.equal(sent.length, 1);

  // A month later, a new purchase: a receipt, never a second welcome.
  db.tables.charge.push({ id: "ch-0", customerId: "cust-1", clinicId: "clinic-a", status: "paid", amountCents: 150000, fortisTransactionId: "tx-1", createdAt: clock });
  later(31 * DAY);
  const next = await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "clinic_charge", chargeId: "ch-2", amountCents: 26014, at: clock });
  assert.equal(next?.welcome, undefined);
  assert.equal(next?.receipt?.status, "sent");
  assert.match(sent[1].text, /we received your Oak Clinic payment of \$260\.14 on Jan 8/);
  assert.equal(events("welcome").length, 1);
});

test("no account-text consent: nothing is sent and no text row is made; texting off records nothing", async () => {
  const r = await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-9", amountCents: 1000, at: clock });
  assert.equal(r?.welcome?.status, "skipped");
  assert.equal(r?.welcome?.reason, "no_consent");
  assert.equal(outTexts().length, 0);
  assert.equal(sent.length, 0);

  db.tables.callCenterSettings[0].smsEnabled = false;
  db.tables.flowEvent.length = 0;
  consent({ billing: true });
  assert.deepEqual(await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-10", amountCents: 1000, at: clock }), {});
  assert.equal(events().length, 0);
});

test("a paused welcome sends the receipt instead; renewals never welcome", async () => {
  consent({ billing: true });
  db.tables.clinicFlowSettings.push({ clinicId: "clinic-a", pausedFlows: ["welcome"], cardRequestDays: [] });
  const r = await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-1", amountCents: 1000, at: clock });
  assert.equal(r?.welcome, undefined);
  assert.equal(r?.receipt?.status, "sent");
  db.tables.clinicFlowSettings.length = 0;
  const renewal = await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "renewal", chargeId: "ch-5", amountCents: 26014, at: clock });
  assert.equal(renewal?.welcome, undefined);
  assert.equal(renewal?.receipt?.status, "sent");
});

test("after a billing run: one receipt per payment, and one card-declined text per period with a save-card link", async () => {
  consent({ billing: true });
  db.tables.subscription.push({ id: "sub-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, status: "active", processor: "fortis", nextPaymentOn: new Date("2026-12-08T00:00:00Z") });
  db.tables.charge.push({ id: "ch-1", customerId: "cust-1", clinicId: "clinic-a", status: "paid", amountCents: 26014, fortisTransactionId: "tx-1" });
  const paid = [{ kind: "subscription" as const, targetId: "sub-1", periodKey: "2026-12-08", amountCents: 26014, outcome: "paid", chargeId: "ch-1" }];
  assert.equal((await billingRunTexts(paid, clock)).receipts, 1);
  assert.equal((await billingRunTexts(paid, clock)).receipts, 0, "never twice for one charge");

  const declined = [{ kind: "subscription" as const, targetId: "sub-1", periodKey: "2027-01-08", amountCents: 26014, outcome: "declined" }];
  assert.equal((await billingRunTexts(declined, clock)).failedCard, 1);
  const text = sent.at(-1)!.text;
  assert.match(text, /your Oak Clinic plan payment of \$260\.14 didn't go through\. Please update your card here: https:\/\/revosportal\.test\/pay\/save-card\/[0-9a-f]{48} /);
  const link = db.tables.checkoutSession.find((s) => s.mode === "save_card")!;
  assert.equal(JSON.parse(String(link.metadataJson)).flow, "failed_card");
  // The next retry's decline in the same period: no second text.
  assert.equal((await billingRunTexts(declined, clock)).failedCard, 0);
  // Another period: a new text, with the same open link.
  later(31 * DAY);
  await billingRunTexts([{ ...declined[0], periodKey: "2027-02-08" }], clock);
  assert.equal(db.tables.checkoutSession.length, 1);
  assert.ok(sent.at(-1)!.text.includes(String(link.url)));
});

test("renewal reminders go once, a few days before, only for plans RevOS bills", async () => {
  consent({ billing: true });
  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", lastDigits: "4242", isActive: true, fortisAccountVaultId: "v1" });
  db.tables.subscription.push(
    { id: "sub-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, status: "active", processor: "fortis", paymentMethodId: "pm-1", nextPaymentOn: new Date("2026-12-10T00:00:00Z") },
    { id: "sub-2", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, status: "active", processor: "fortis", nextPaymentOn: new Date("2026-12-20T00:00:00Z") },
    { id: "sub-3", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, status: "active", processor: "lunarpay", nextPaymentOn: new Date("2026-12-10T00:00:00Z") },
  );
  const r = await runPreChargeNotices(clock);
  assert.equal(r.sent, 1);
  assert.match(sent[0].text, /payment of \$260\.14 is scheduled for Dec 10 on your card ending in 4242\./);
  assert.equal((await runPreChargeNotices(clock)).sent, 0);
});

// ─────────────────────────────────────────────────────────────── Push

test("Push: a sold patient with no card gets card requests on schedule until a card arrives", async () => {
  consent({ billing: true });
  db.tables.flashReport.push({ id: "r1", clinicId: "clinic-a", day: "2026-12-07", userId: "u1" });
  db.tables.flashConsult.push({ id: "fc1", reportId: "r1", customerId: "cust-1", status: "sold", firstName: "Pat", lastInitial: "D", position: 0 });
  const list = await pushList({ now: clock });
  assert.deepEqual(list.map((p) => [p.customerId, p.via, p.daysWaiting]), [["cust-1", "flash", 1]]);

  const r1 = await runCardRequests(clock);
  assert.deepEqual([r1.enrolled, r1.sent], [1, 1]);
  assert.match(sent[0].text, /to finish setting up your Oak Clinic plan, please add a card here: https:\/\/revosportal\.test\/pay\/save-card\//);
  assert.equal((await runCardRequests(clock)).sent, 0, "one text per step");
  later(2 * DAY);
  assert.equal((await runCardRequests(clock)).sent, 1, "day 2");
  // A card arrives: no more requests.
  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", isActive: true, fortisAccountVaultId: "v1" });
  later(3 * DAY);
  const r3 = await runCardRequests(clock);
  assert.equal(r3.sent, 0);
  assert.equal(db.tables.flowEnrollment[0].status, "done");
  assert.equal(db.tables.flowEnrollment[0].stopReason, "card_added");
});

test("a card saved through the link goes on a renewal being retried (no charge now) and stops card requests", async () => {
  db.tables.paymentMethod.push({ id: "pm-old", customerId: "cust-1", isActive: true, fortisAccountVaultId: "v-old" }, { id: "pm-new", customerId: "cust-1", isActive: true, fortisAccountVaultId: "v-new" });
  db.tables.subscription.push(
    { id: "sub-dunning", customerId: "cust-1", clinicId: "clinic-a", status: "active", processor: "fortis", paymentMethodId: "pm-old", consecutiveFailures: 2 },
    { id: "sub-fine", customerId: "cust-1", clinicId: "clinic-a", status: "active", processor: "fortis", paymentMethodId: "pm-old", consecutiveFailures: 0 },
  );
  db.tables.flowEnrollment.push({ id: "en-1", flow: "card_request", customerId: "cust-1", refKey: "push:2026-12-07", startedAt: clock, status: "active", step: 1 });
  const r = await afterCardSaved({ customerId: "cust-1", paymentMethodId: "pm-new", clinicId: "clinic-a" });
  assert.deepEqual(r, { switched: 1, stoppedRequests: 1 });
  assert.equal(db.tables.subscription.find((s) => s.id === "sub-dunning")!.paymentMethodId, "pm-new");
  assert.equal(db.tables.subscription.find((s) => s.id === "sub-fine")!.paymentMethodId, "pm-old");
  assert.ok(db.tables.auditLog.some((a) => a.action === "subscription.card_from_link"));
});

// ─────────────────────────────────────────────────────────────── fees

test("no-show and late-cancel fees: made on the desk's mark, once per appointment", async () => {
  const appt = new Date("2026-12-08T22:00:00Z");
  db.tables.lead.push({ id: "lead-1", clinicId: "clinic-a", phone: PAT, stage: "resched", customerId: "cust-1" });
  const r = await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "noshow", apptBefore: appt, now: new Date("2026-12-08T23:00:00Z") });
  assert.equal(r.created, true);
  assert.match(r.message!, /\$100\.00 no-show fee is waiting for a super admin/);
  assert.equal(db.tables.noShowFee[0].status, "pending");
  assert.equal(db.tables.noShowFee[0].kind, "no_show");
  assert.ok(db.tables.leadActivity.some((a) => a.outcome === "fee_pending"));
  // The same appointment again: no second fee.
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "noshow", apptBefore: appt, now: clock })).created, false);
  // A cancel two days ahead isn't late; three hours ahead is.
  const later2 = new Date("2026-12-12T20:00:00Z");
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "cancel", apptBefore: later2, now: new Date("2026-12-10T20:00:00Z") })).created, false);
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "cancel", apptBefore: later2, now: new Date("2026-12-12T17:00:00Z") })).created, true);
  assert.equal(db.tables.noShowFee[1].kind, "late_cancel");
  // A no-show marked before the appointment time, or a cancel recorded after it: no fee.
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "noshow", apptBefore: new Date("2026-12-20T20:00:00Z"), now: clock })).created, false);
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "cancel", apptBefore: new Date("2026-12-07T20:00:00Z"), now: clock })).created, false);
  // Paused at the clinic: none.
  db.tables.clinicFlowSettings.push({ clinicId: "clinic-a", pausedFlows: ["noshow_fee"], cardRequestDays: [] });
  assert.equal((await feeAfterDesk({ clinicId: "clinic-a", leadId: "lead-1", userId: "u1", action: "noshow", apptBefore: new Date("2026-12-06T20:00:00Z"), now: clock })).created, false);
  assert.equal(db.tables.noShowFee.length, 2);
});

test("a fee is charged only on approval, once; declines can be retried; a lost answer is looked up first", async () => {
  db.tables.noShowFee.push({ id: "fee-1", clinicId: "clinic-a", leadId: "lead-1", customerId: "cust-1", apptAt: clock, kind: "no_show", amountCents: 10000, status: "pending", attempts: 0 });
  // No card on file: nothing happens.
  const noCard = await decideFee({ feeId: "fee-1", action: "approve", userId: "admin", role: "SUPER_ADMIN" });
  assert.equal(noCard.ok, false);
  assert.equal(db.tables.noShowFee[0].status, "pending");

  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", isActive: true, isDefault: true, fortisAccountVaultId: "31efa3732483237895c9a23d" });
  const charge = mock.method(payments, "charge", async (o: { amount: number; reference?: string; kind: string }) => ({
    data: { id: "11e95f8ec39de8fbdb0a4f1a", amount: o.amount, status: "paid" as const, paymentMethod: "cc" as const },
    reference: o.reference ?? "r",
  }));
  const ok = await decideFee({ feeId: "fee-1", action: "approve", userId: "admin", role: "SUPER_ADMIN" });
  assert.deepEqual([ok.ok, ok.ok && ok.status], [true, "charged"]);
  assert.equal(charge.mock.callCount(), 1);
  const sentCharge = charge.mock.calls[0].arguments[0] as { kind: string; reference: string; amount: number };
  assert.deepEqual([sentCharge.kind, sentCharge.reference, sentCharge.amount], ["one_off", feeReference("fee-1", 1), 10000]);
  assert.equal(db.tables.charge.length, 1);
  assert.equal(db.tables.noShowFee[0].chargeId, db.tables.charge[0].id);
  // Approving again (a double click, another admin): never a second charge.
  assert.equal((await decideFee({ feeId: "fee-1", action: "approve", userId: "admin", role: "SUPER_ADMIN" })).ok, false);
  assert.equal((await decideFee({ feeId: "fee-1", action: "waive", userId: "admin", role: "SUPER_ADMIN" })).ok, false);
  assert.equal(charge.mock.callCount(), 1);

  // Declined, then approved again: a second try with its own reference.
  mock.restoreAll();
  mock.method(console, "error", () => {});
  db.tables.noShowFee.push({ id: "fee-2", clinicId: "clinic-a", leadId: "lead-2", customerId: "cust-1", apptAt: clock, kind: "late_cancel", amountCents: 10000, status: "pending", attempts: 0 });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined: NSF", 402, "declined"); });
  assert.equal((await decideFee({ feeId: "fee-2", action: "approve", userId: "admin", role: "SUPER_ADMIN" })).ok, false);
  assert.equal(db.tables.noShowFee[1].status, "declined");
  mock.restoreAll();
  mock.method(console, "error", () => {});
  const retry = mock.method(payments, "charge", async (o: { amount: number; reference?: string }) => ({
    data: { id: "11e95f8ec39de8fbdb0a4f1b", amount: o.amount, status: "paid" as const, paymentMethod: "cc" as const },
    reference: o.reference ?? "r",
  }));
  assert.equal((await decideFee({ feeId: "fee-2", action: "approve", userId: "admin", role: "SUPER_ADMIN" })).ok, true);
  assert.equal((retry.mock.calls[0].arguments[0] as { reference: string }).reference, feeReference("fee-2", 2));

  // No answer from Fortis: "unknown"; approving again finds it in Fortis instead of charging.
  mock.restoreAll();
  mock.method(console, "error", () => {});
  db.tables.noShowFee.push({ id: "fee-3", clinicId: "clinic-a", leadId: "lead-3", customerId: "cust-1", apptAt: clock, kind: "no_show", amountCents: 10000, status: "pending", attempts: 0 });
  mock.method(payments, "charge", async () => { throw new PaymentError("Fortis didn't answer in time.", 504, "unknown"); });
  assert.equal((await decideFee({ feeId: "fee-3", action: "approve", userId: "admin", role: "SUPER_ADMIN" })).ok, false);
  assert.equal(db.tables.noShowFee[2].status, "unknown");
  mock.restoreAll();
  const again = mock.method(payments, "charge", async () => { throw new Error("must not charge again"); });
  const find = mock.method(payments, "findCharge", async () => ({ id: "11e95f8ec39de8fbdb0a4f1c", amount: 10000, status: "paid" as const, paymentMethod: "cc" as const }));
  const found = await decideFee({ feeId: "fee-3", action: "approve", userId: "admin", role: "SUPER_ADMIN" });
  assert.equal(found.ok, true);
  assert.equal(again.mock.callCount(), 0);
  assert.equal(find.mock.calls[0].arguments[0], feeReference("fee-3", 1));
  assert.equal(db.tables.noShowFee[2].status, "charged");
});

// ─────────────────────────────────────────────────────────────── win-back

test("win-back: 30 days after the last plan ends, back on the desk with an offer; a follow-up 30 days later", async () => {
  consent({ marketing: true });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  const r1 = await runWinBack(clock);
  assert.deepEqual([r1.enrolled, r1.onDesk, r1.texts], [1, 1, 1]);
  const lead = db.tables.lead[0];
  assert.deepEqual([lead.source, lead.stage, lead.priority, lead.customerId], ["win_back", "new", true, "cust-1"]);
  assert.ok(lead.winBackAt);
  assert.equal(outTexts()[0].kind, "winback");
  assert.equal(outTexts()[0].purpose, "marketing");
  assert.equal(outTexts()[0].leadId, lead.id, "replies reach the desk");
  assert.match(sent[0].text, /we miss you at Oak Clinic! .* call \(214\) 555-0100 to book a visit\. Reply STOP to opt out\.$/);
  assert.equal((await runWinBack(clock)).onDesk, 0, "nothing more until the follow-up");

  later(30 * DAY);
  const r2 = await runWinBack(clock);
  assert.deepEqual([r2.onDesk, r2.texts, r2.done], [1, 1, 1]);
  assert.match(sent[1].text, /Oak Clinic has openings this month/);
  assert.equal(db.tables.flowEnrollment[0].status, "done");
});

test("win-back never takes up a patient who disputed a charge: recorded as stopped, nothing sent", async () => {
  consent({ marketing: true });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  db.tables.dispute.push({ id: "dsp-1", caseNumber: "case-1", customerId: "cust-1", status: "CLOSED", amountCents: 26014, cycle: 1 });
  const r = await runWinBack(clock);
  assert.deepEqual([r.enrolled, r.stopped, r.onDesk, r.texts], [0, 1, 0, 0]);
  assert.deepEqual([db.tables.flowEnrollment[0].status, db.tables.flowEnrollment[0].stopReason], ["stopped", "disputed"]);
  assert.equal(db.tables.lead.length, 0, "not put back on the desk");
  assert.equal(sent.length, 0);
  assert.equal(db.tables.auditLog.filter((a) => a.action === "flow.winback.stopped").length, 1);
  // Recorded once: the next run leaves it.
  assert.deepEqual([(await runWinBack(clock)).stopped, db.tables.flowEnrollment.length], [0, 1]);
});

test("win-back stops a patient already enrolled when a dispute arrives before their step", async () => {
  consent({ marketing: true });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 20 * DAY), cancelReason: "manual" });
  assert.equal((await runWinBack(clock)).enrolled, 1);
  db.tables.dispute.push({ id: "dsp-1", caseNumber: "case-1", customerId: "cust-1", status: "OPEN", amountCents: 26014, cycle: 1 });
  later(11 * DAY);
  const r = await runWinBack(clock);
  assert.deepEqual([r.stopped, r.onDesk, r.texts], [1, 0, 0]);
  assert.equal(db.tables.flowEnrollment[0].stopReason, "disputed");
  assert.equal(sent.length, 0);
});

test("a dispute after win-back put the patient on the desk takes their lead off it, even between steps and once worked", async () => {
  consent({ marketing: true });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  assert.equal((await runWinBack(clock)).onDesk, 1);
  const leadId = db.tables.lead[0].id;
  const lead = () => db.tables.lead.find((l) => l.id === leadId)!;
  // The desk has called once since (no longer "new") and set a call back.
  Object.assign(lead(), { stage: "nurture", callbackAt: new Date(clock.getTime() + 2 * DAY) });
  db.tables.dispute.push({ id: "dsp-1", caseNumber: "case-1", customerId: "cust-1", status: "OPEN", amountCents: 26014, cycle: 1 });
  later(3 * DAY); // well before the follow-up step
  const r = await runWinBack(clock);
  assert.equal(r.offDesk, 1);
  assert.deepEqual([lead().stage, lead().lostReason, lead().priority, lead().callbackAt], ["lost", "Disputed a charge", false, null]);
  assert.equal(db.tables.auditLog.filter((a) => a.action === "flow.winback.off_desk").length, 1);
  assert.equal((await runWinBack(clock)).offDesk, 0, "once off, left alone");
  // A booked lead is never touched.
  Object.assign(lead(), { stage: "booked", lostReason: null });
  assert.equal((await runWinBack(clock)).offDesk, 0);
  assert.equal(lead().stage, "booked");
});

test("win-back stops for a new plan, and sends no offer without offer consent (the desk step still happens)", async () => {
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "auto_failed" });
  const r = await runWinBack(clock);
  assert.deepEqual([r.onDesk, r.texts], [1, 0]);
  assert.equal(events("winback")[0].detail, "no_consent");
  // They come back on a new plan before the follow-up: it stops.
  db.tables.subscription.push({ id: "sub-new", customerId: "cust-1", clinicId: "clinic-a", status: "active", processor: "fortis" });
  later(30 * DAY);
  const r2 = await runWinBack(clock);
  assert.equal(r2.stopped, 1);
  assert.equal(db.tables.flowEnrollment[0].stopReason, "new_plan");
});

// ─────────────────────────────────────────────────────────────── anomaly

test("unanswered texts: a patient texted and nobody answered within a business day", async () => {
  const check = flowChecks.find((c) => c.kind === "unanswered_text")!;
  // Friday Dec 11, 10 AM Central.
  const at = new Date("2026-12-11T16:00:00Z");
  db.tables.smsMessage.push(
    { id: "in-1", direction: "in", kind: "inbound", purpose: "reply", phone: PAT, body: encryptField("Can I move my payment date?"), status: "received", clinicId: "clinic-a", customerId: "cust-1", createdAt: at },
    { id: "in-2", direction: "in", kind: "inbound", purpose: "reply", phone: "2145550124", body: encryptField("STOP"), status: "received", clinicId: "clinic-a", createdAt: at },
  );
  assert.equal((await check.run(new Date("2026-12-14T15:00:00Z"))).length, 0, "Monday 9 AM: still within a business day");
  const items = await check.run(new Date("2026-12-14T17:00:00Z"));
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].customerId, items[0].clinicId, items[0].title, items[0].href], ["cust-1", "clinic-a", "Texted and nobody answered", "/clinic/customers/cust-1"]);
  assert.ok(!/Pat|Doe/.test(items[0].title + items[0].detail), "no names: the queue shows the patient");
  assert.ok(!items[0].detail.includes("payment date"), "never what they wrote");
  // A person texted them back: answered.
  db.tables.smsMessage.push({ id: "out-1", direction: "out", kind: "test", purpose: "test", phone: PAT, body: "", status: "sent", sentById: "staff-1", createdAt: new Date("2026-12-11T18:00:00Z") });
  assert.equal((await check.run(new Date("2026-12-14T17:00:00Z"))).length, 0);
});

// ─────────────────────────────────────────────────────────────── review fixes

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("two admins approving the same unconfirmed fee at once: one charge, never two", async () => {
  // The review's repro: B's request starts while A's is in flight, and B's
  // Fortis lookup answers after A has charged.
  db.tables.noShowFee.push({ id: "fee-u", clinicId: "clinic-a", leadId: "lead-1", customerId: "cust-1", apptAt: clock, kind: "no_show", amountCents: 10000, status: "unknown", attempts: 1, updatedAt: clock });
  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", isActive: true, isDefault: true, fortisAccountVaultId: "v1" });
  let lookups = 0;
  mock.method(payments, "findCharge", async () => {
    const n = ++lookups;
    await sleep(n === 1 ? 5 : 60);
    return null;
  });
  const refs: string[] = [];
  mock.method(payments, "charge", async (o: { amount: number; reference: string }) => {
    refs.push(o.reference);
    await sleep(10);
    return { data: { id: `txn-${refs.length}`, amount: o.amount, status: "paid" as const, paymentMethod: "cc" as const }, reference: o.reference };
  });
  const a = decideFee({ feeId: "fee-u", action: "approve", userId: "admin-a", role: "SUPER_ADMIN", now: clock });
  await sleep(1);
  const b = decideFee({ feeId: "fee-u", action: "approve", userId: "admin-b", role: "SUPER_ADMIN", now: clock });
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(refs, [feeReference("fee-u", 2)], "charged once, as the second try");
  assert.equal(db.tables.charge.length, 1);
  assert.equal(db.tables.noShowFee[0].status, "charged");
  assert.equal(db.tables.noShowFee[0].attempts, 2);
  assert.deepEqual([ra.ok, rb.ok], [true, false]);
  assert.equal(!rb.ok && rb.status, 409);
});

test("a fee stuck 'charging' can be checked in Fortis (no charge); a fresh one can't be touched", async () => {
  db.tables.noShowFee.push({ id: "fee-c", clinicId: "clinic-a", leadId: "lead-9", customerId: "cust-1", apptAt: clock, kind: "no_show", amountCents: 10000, status: "charging", attempts: 1, updatedAt: clock });
  const charge = mock.method(payments, "charge", async () => {
    throw new Error("must not charge");
  });
  const find = mock.method(payments, "findCharge", async () => ({ id: "txn-found", amount: 10000, status: "paid" as const, paymentMethod: "cc" as const }));
  const fresh = await decideFee({ feeId: "fee-c", action: "check", userId: "admin", role: "SUPER_ADMIN", now: new Date(clock.getTime() + 60_000) });
  assert.equal(fresh.ok, false, "a charge may still be in flight");
  assert.equal(find.mock.callCount(), 0);
  const stale = await decideFee({ feeId: "fee-c", action: "check", userId: "admin", role: "SUPER_ADMIN", now: new Date(clock.getTime() + STUCK_CHARGING_MS + 60_000) });
  assert.equal(stale.ok, true);
  assert.equal(find.mock.calls[0].arguments[0], feeReference("fee-c", 1));
  assert.equal(db.tables.noShowFee[0].status, "charged");
  assert.equal(db.tables.charge.length, 1);
  assert.equal(charge.mock.callCount(), 0);
});

test("the account-texts box after a STOP turns on account texts only; a win-back offer stays off", async () => {
  consent({ appointments: true, marketing: true, billing: false });
  await optOut(PAT, "STOP");
  const r = await recordAccountConsent({ phone: PAT, source: "web:/pay", clinicId: "clinic-a", customerId: "cust-1", disclosure: "x", disclosureVersion: "v", ip: "1.2.3.4", userAgent: null });
  assert.equal(r.changed, true);
  const row = db.tables.smsConsent[0];
  assert.deepEqual([row.billing, row.appointments, row.marketing, row.optedOutAt], [true, false, false, null]);
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  const wb = await runWinBack(clock);
  assert.equal(wb.texts, 0);
  assert.equal(events("winback")[0].detail, "no_consent");
  assert.equal(sent.length, 0);
});

test("START for a number that only agreed to account texts brings back only account texts", async () => {
  consent({ appointments: false, marketing: false, billing: true });
  await optOut(PAT, "STOP");
  await optIn(PAT, "START");
  const row = db.tables.smsConsent[0];
  assert.deepEqual([row.billing, row.appointments, row.marketing, row.optedOutAt], [true, false, false, null]);
  // A number we'd never seen still gets appointment texts on START.
  await optIn("2145550199", "START");
  assert.equal(db.tables.smsConsent.find((c) => c.phone === "2145550199")!.appointments, true);
});

test("account texts wait for their own switch, even with texting on", async () => {
  consent({ billing: true });
  db.tables.callCenterSettings[0].accountTextsEnabled = false;
  assert.deepEqual(await paymentTexts({ customerId: "cust-1", clinicId: "clinic-a", source: "pay_link", fortisTransactionId: "tx-1", amountCents: 1000, at: clock }), {});
  db.tables.flashReport.push({ id: "r1", clinicId: "clinic-a", day: "2026-12-07", userId: "u1" });
  db.tables.flashConsult.push({ id: "fc1", reportId: "r1", customerId: "cust-1", status: "sold", firstName: "Pat", lastInitial: "D", position: 0 });
  assert.equal((await runCardRequests(clock)).enrolled, 0);
  assert.equal(events().length, 0);
  assert.equal(sent.length, 0);
});

test("card requests skip sales older than the lookback; a paused clinic doesn't hold up the others", async () => {
  db.tables.clinic.push({ id: "clinic-b", name: "Elm Clinic", isActive: true });
  db.tables.callRules.push({ clinicId: "clinic-b", timezone: "America/Chicago" });
  db.tables.customer.push({ id: "cust-2", clinicId: "clinic-b", firstName: "Lee", phone: "2145550124", isActive: true });
  db.tables.smsConsent.push({ phone: "2145550124", appointments: false, marketing: false, billing: true, source: "web:/pay", optedOutAt: null, updatedAt: clock });
  db.tables.flashReport.push({ id: "r-old", clinicId: "clinic-a", day: "2026-09-01", userId: "u1" }, { id: "r-b", clinicId: "clinic-b", day: "2026-12-07", userId: "u1" });
  db.tables.flashConsult.push(
    { id: "fc-old", reportId: "r-old", customerId: "cust-1", status: "sold", firstName: "Pat", lastInitial: "D", position: 0 },
    { id: "fc-b", reportId: "r-b", customerId: "cust-2", status: "push", firstName: "Lee", lastInitial: "R", position: 0 },
  );
  const r = await runCardRequests(clock);
  assert.equal(r.enrolled, 1, "the September sale is past the 60-day lookback");
  assert.equal(db.tables.flowEnrollment[0].customerId, "cust-2");
  // 300 due requests at a paused clinic don't take the batch from clinic-b's.
  db.tables.clinicFlowSettings.push({ clinicId: "clinic-a", pausedFlows: ["card_request"], cardRequestDays: [] });
  for (let i = 0; i < 300; i++) {
    const at = new Date(clock.getTime() - 9 * DAY);
    db.tables.flowEnrollment.push({ id: `p-${i}`, flow: "card_request", clinicId: "clinic-a", customerId: `x-${i}`, refKey: "push:x", startedAt: at, nextAt: at, status: "active", step: 1 });
  }
  later(2 * DAY);
  const r2 = await runCardRequests(clock);
  assert.equal(r2.sent, 1, "clinic-b's day-2 request still goes");
});

test("win-back keeps what the desk knew, never touches a lead with a call back ahead, and uses a plan's real end date", async () => {
  consent({ marketing: true });
  db.tables.lead.push({ id: "lead-w", clinicId: "clinic-a", phone: PAT, stage: "lost", lostReason: "Not interested", attempts: 3, priority: false, callbackAt: null, apptAt: null });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  await runWinBack(clock);
  const before = db.tables.leadActivity.find((a) => a.leadId === "lead-w" && a.outcome === "winback")!;
  assert.match(String(decryptField(before.note as string)), /^Before win-back: was lost; lost reason: Not interested; 3 tries\.$/);
  assert.equal(db.tables.lead[0].stage, "new");

  // The follow-up 30 days later: the desk set a call back for next week, so the lead is left alone.
  db.tables.lead[0].stage = "nurture";
  db.tables.lead[0].callbackAt = new Date(clock.getTime() + 37 * DAY);
  later(30 * DAY);
  const r = await runWinBack(clock);
  assert.equal(r.onDesk, 0);
  assert.equal(r.texts, 1, "the offer text still goes");
  assert.equal(db.tables.lead[0].stage, "nurture");
  assert.ok(db.tables.lead[0].callbackAt);

  // An installment plan ends on its last item's date, not when its row last changed.
  const items = JSON.stringify([
    { id: "1", amount: 75000, date: "2026-10-01", status: "paid" },
    { id: "2", amount: 75000, date: "2026-11-01", status: "paid" },
  ]);
  assert.equal(scheduleEndedAt({ paymentsJson: items, updatedAt: new Date("2026-12-05T00:00:00Z") }).toISOString(), "2026-11-01T00:00:00.000Z");
  // Cancelled before its last item: when it was cancelled.
  assert.equal(scheduleEndedAt({ paymentsJson: items, updatedAt: new Date("2026-10-15T00:00:00Z") }).toISOString(), "2026-10-15T00:00:00.000Z");
});

test("afterResponse runs the work right away outside a request, and never throws", async () => {
  assert.equal(await afterResponse("t", async () => 7), 7);
  assert.equal(
    await afterResponse("t", async () => {
      throw new Error("boom");
    }),
    null,
  );
});

// ─────────────────────────────────────────────────────────────── verification fixes

test("an account text held overnight doesn't go once account texts are switched off", async () => {
  consent({ billing: true });
  // 3 AM Central: held until 8 AM by quiet hours.
  clock = new Date("2026-12-08T09:00:00Z");
  const held = await queueText({ phone: PAT, kind: "receipt", body: "Premier Wellness: Thanks, we got your payment. Reply STOP to opt out.", clinicId: "clinic-a", customerId: "cust-1" });
  assert.equal(held.status, "queued");
  assert.equal(sent.length, 0);
  db.tables.callCenterSettings[0].accountTextsEnabled = false;
  clock = new Date("2026-12-08T15:00:00Z");
  await processQueue();
  assert.equal(sent.length, 0);
  assert.deepEqual([outTexts()[0].status, outTexts()[0].skipReason], ["skipped", "account_texts_off"]);
});

test("a spoken yes after STOP turns appointment texts back on, never account texts or offers", async () => {
  consent({ appointments: true, marketing: true, billing: true });
  await optOut(PAT, "STOP");
  db.tables.lead.push({ id: "lead-v", clinicId: "clinic-a", phone: PAT, stage: "new" });
  await recordVerbalConsent({ phone: PAT, clinicId: "clinic-a", leadId: "lead-v", staffId: "u1", staffRole: "CALL_AGENT" });
  const row = db.tables.smsConsent[0];
  assert.deepEqual([row.appointments, row.marketing, row.billing, row.optedOutAt], [true, false, false, null]);
});

test("a stuck-charge check that runs while the charge goes through: the fee ends charged, with its Charge row", async () => {
  db.tables.noShowFee.push({ id: "fee-r", clinicId: "clinic-a", leadId: "lead-r", customerId: "cust-1", apptAt: clock, kind: "no_show", amountCents: 10000, status: "pending", attempts: 0 });
  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", isActive: true, isDefault: true, fortisAccountVaultId: "v1" });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  mock.method(payments, "charge", async (o: { amount: number; reference: string }) => {
    await gate;
    return { data: { id: "txn-late", amount: o.amount, status: "paid" as const, paymentMethod: "cc" as const }, reference: o.reference };
  });
  mock.method(payments, "findCharge", async () => null);
  const a = decideFee({ feeId: "fee-r", action: "approve", userId: "admin-a", role: "SUPER_ADMIN", now: clock });
  await sleep(5);
  // Someone presses "Check in Fortis" on it as stuck; Fortis hasn't got it yet.
  const b = await decideFee({ feeId: "fee-r", action: "check", userId: "admin-b", role: "SUPER_ADMIN", now: new Date(clock.getTime() + STUCK_CHARGING_MS + 60_000) });
  assert.equal(b.ok, true);
  assert.equal(db.tables.noShowFee[0].status, "declined");
  release();
  const ra = await a;
  assert.equal(ra.ok, true);
  const fee = db.tables.noShowFee[0];
  assert.deepEqual([fee.status, fee.fortisTransactionId], ["charged", "txn-late"]);
  assert.equal(db.tables.charge.length, 1);
  assert.equal(fee.chargeId, db.tables.charge[0].id);
});

test("win-back for a plan that ended long ago: the follow-up still waits its 30 days after the first step", async () => {
  consent({ marketing: true });
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 75 * DAY), cancelReason: "manual" });
  const r1 = await runWinBack(clock);
  assert.equal(r1.onDesk, 1);
  const en = db.tables.flowEnrollment[0];
  assert.equal((en.nextAt as Date).toISOString(), new Date(clock.getTime() + 30 * DAY).toISOString());
  later(60 * 60_000);
  const r2 = await runWinBack(clock);
  assert.deepEqual([r2.onDesk, r2.texts], [0, 0], "nothing an hour later");
  assert.equal(sent.length, 1);
});

test("win-back never resets a lead the desk has booked, is rebooking or saw, prefers the patient's own lead, and respects DNC anywhere", async () => {
  consent({ marketing: true });
  const ended = (id: string, customerId = "cust-1") =>
    db.tables.subscription.push({ id, customerId, clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });

  // Booked with a past appointment (no-show never marked): stops, untouched.
  db.tables.lead.push({ id: "lead-b", clinicId: "clinic-a", phone: PAT, stage: "booked", apptAt: new Date(clock.getTime() - 5 * DAY), customerId: "cust-1" });
  ended("sub-1");
  await runWinBack(clock);
  assert.equal(db.tables.lead[0].stage, "booked");
  assert.equal(db.tables.flowEnrollment[0].stopReason, "booked");

  // Rebooking: left as it is (the offer text still goes).
  db.tables.customer.push({ id: "cust-r", clinicId: "clinic-a", firstName: "Rae", phone: "2145550126" });
  db.tables.smsConsent.push({ phone: "2145550126", appointments: false, marketing: true, billing: false, source: "web:/text-reminders", optedOutAt: null, updatedAt: clock });
  db.tables.lead.push({ id: "lead-r", clinicId: "clinic-a", phone: "2145550126", stage: "resched", apptAt: null, nextDueDay: "2026-12-09", customerId: "cust-r" });
  ended("sub-2", "cust-r");
  const r = await runWinBack(clock);
  assert.equal(db.tables.lead.find((l) => l.id === "lead-r")!.stage, "resched");
  assert.equal(r.onDesk, 0);

  // Their own (linked) lead wins over another lead with their number; its next due day goes into the history line.
  db.tables.customer.push({ id: "cust-l", clinicId: "clinic-a", firstName: "Lou", phone: "2145550127" });
  db.tables.lead.push(
    { id: "lead-own", clinicId: "clinic-a", phone: "2145550199", stage: "cycle", nextDueDay: "2026-12-10", attempts: 2, customerId: "cust-l" },
    { id: "lead-num", clinicId: "clinic-a", phone: "2145550127", stage: "lost", customerId: null },
  );
  ended("sub-3", "cust-l");
  await runWinBack(clock);
  assert.equal(db.tables.lead.find((l) => l.id === "lead-own")!.stage, "new");
  assert.equal(db.tables.lead.find((l) => l.id === "lead-num")!.stage, "lost");
  const line = db.tables.leadActivity.find((a) => a.leadId === "lead-own" && a.outcome === "winback")!;
  assert.match(String(decryptField(line.note as string)), /next due 2026-12-10/);

  // Do not call on a lead at another clinic: stops.
  db.tables.customer.push({ id: "cust-d", clinicId: "clinic-a", firstName: "Dee", phone: "2145550128" });
  db.tables.lead.push({ id: "lead-dnc", clinicId: "clinic-z", phone: "2145550128", stage: "dnc" });
  ended("sub-4", "cust-d");
  await runWinBack(clock);
  assert.equal(db.tables.flowEnrollment.find((e) => e.customerId === "cust-d")!.stopReason, "do_not_call");
  assert.equal(db.tables.lead.filter((l) => l.phone === "2145550128").length, 1, "no new lead made");
});

test("win-back enrolment stops when the run is out of time, and says there's more", async () => {
  db.tables.subscription.push({ id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", processor: "fortis", cancelledAt: new Date(clock.getTime() - 31 * DAY), cancelReason: "manual" });
  const r = await runWinBack(clock, () => true);
  assert.deepEqual([r.enrolled, r.more], [0, true]);
});

test("a declined plan installment gets the card-declined text once, and the card saved goes on that plan", async () => {
  consent({ billing: true });
  db.tables.paymentMethod.push({ id: "pm-old", customerId: "cust-1", isActive: true, fortisAccountVaultId: "v-old" }, { id: "pm-new", customerId: "cust-1", isActive: true, fortisAccountVaultId: "v-new" });
  db.tables.paymentSchedule.push(
    {
      id: "plan-1",
      customerId: "cust-1",
      clinicId: "clinic-a",
      status: "active",
      processor: "fortis",
      paymentMethodId: "pm-old",
      paymentsJson: JSON.stringify([{ id: "it-1", amount: 51989, date: "2026-12-08", status: "failed" }, { id: "it-2", amount: 51989, date: "2027-01-08", status: "pending" }]),
    },
    { id: "plan-fine", customerId: "cust-1", clinicId: "clinic-a", status: "active", processor: "fortis", paymentMethodId: "pm-old", paymentsJson: JSON.stringify([{ id: "x", amount: 100, date: "2027-01-01", status: "pending" }]) },
  );
  const declined = [{ kind: "installment" as const, targetId: "plan-1", periodKey: "it-1", amountCents: 51989, outcome: "declined" }];
  assert.equal((await billingRunTexts(declined, clock)).failedCard, 1);
  assert.match(sent.at(-1)!.text, /plan payment of \$519\.89 didn't go through\. Please update your card here: https:\/\/revosportal\.test\/pay\/save-card\//);
  assert.equal((await billingRunTexts(declined, clock)).failedCard, 0, "once per installment");
  assert.deepEqual(JSON.parse(String(db.tables.checkoutSession[0].metadataJson)).paymentScheduleIds, ["plan-1"]);
  // A card saved through some other link doesn't touch a plan whose card still works.
  await afterCardSaved({ customerId: "cust-1", paymentMethodId: "pm-new", clinicId: "clinic-a" });
  assert.equal(db.tables.paymentSchedule.find((p) => p.id === "plan-1")!.paymentMethodId, "pm-old");
  // Through the link sent for that plan: it goes on the plan.
  await afterCardSaved({ customerId: "cust-1", paymentMethodId: "pm-new", clinicId: "clinic-a", paymentScheduleIds: ["plan-1"] });
  assert.equal(db.tables.paymentSchedule.find((p) => p.id === "plan-1")!.paymentMethodId, "pm-new");
  assert.equal(db.tables.paymentSchedule.find((p) => p.id === "plan-fine")!.paymentMethodId, "pm-old");
  assert.ok(db.tables.auditLog.some((a) => a.action === "payment_schedule.card_from_link"));
});

test("the wording saved for every clinic is sent where a clinic has none; a clinic's own still wins", async () => {
  consent({ billing: true });
  db.tables.callCenterSettings[0].flowTemplatesJson = JSON.stringify({
    failed_card: "Premier Wellness: {{firstName}}, your {{amount}} payment for {{clinic}} was declined. Update it: {{link}} Reply STOP to opt out.",
  });
  db.tables.subscription.push({ id: "sub-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, status: "active", processor: "fortis" });
  await billingRunTexts([{ kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", amountCents: 26014, outcome: "declined" }], clock);
  assert.match(sent.at(-1)!.text, /^Premier Wellness: Pat, your \$260\.14 payment for Oak Clinic was declined\. Update it: https:/);
  db.tables.clinicFlowSettings.push({
    clinicId: "clinic-a",
    pausedFlows: [],
    cardRequestDays: [],
    templatesJson: JSON.stringify({ failed_card: "Premier Wellness: Oak says hi {{firstName}}, card update: {{link}} Reply STOP to opt out." }),
  });
  await billingRunTexts([{ kind: "subscription", targetId: "sub-1", periodKey: "2027-02-08", amountCents: 26014, outcome: "declined" }], clock);
  assert.match(sent.at(-1)!.text, /^Premier Wellness: Oak says hi Pat, card update: https:/);
});

test("a declined last installment (the plan reads completed) still gets the card-declined text", async () => {
  consent({ billing: true });
  db.tables.paymentSchedule.push({
    id: "plan-last",
    customerId: "cust-1",
    clinicId: "clinic-a",
    status: "completed",
    processor: "fortis",
    paymentMethodId: null,
    paymentsJson: JSON.stringify([{ id: "it-9", amount: 51989, date: "2026-12-08", status: "failed" }]),
  });
  const r = await billingRunTexts([{ kind: "installment", targetId: "plan-last", periodKey: "it-9", amountCents: 51989, outcome: "declined" }], clock);
  assert.equal(r.failedCard, 1);
});

test("a declined installment's text reuses the patient's open card link, which then stands for that plan too", async () => {
  consent({ billing: true });
  db.tables.checkoutSession.push({
    id: "sess-open",
    customerId: "cust-1",
    clinicId: "clinic-a",
    mode: "save_card",
    status: "open",
    url: "https://revosportal.test/pay/save-card/abc",
    metadataJson: JSON.stringify({ flow: "card_request" }),
    createdAt: clock,
  });
  db.tables.paymentSchedule.push({
    id: "plan-2",
    customerId: "cust-1",
    clinicId: "clinic-a",
    status: "active",
    processor: "fortis",
    paymentMethodId: "pm-old",
    paymentsJson: JSON.stringify([{ id: "it-1", amount: 10000, date: "2026-12-08", status: "failed" }]),
  });
  await billingRunTexts([{ kind: "installment", targetId: "plan-2", periodKey: "it-1", amountCents: 10000, outcome: "declined" }], clock);
  assert.ok(sent.at(-1)!.text.includes("https://revosportal.test/pay/save-card/abc"));
  assert.deepEqual(JSON.parse(String(db.tables.checkoutSession[0].metadataJson)).paymentScheduleIds, ["plan-2"]);
});
