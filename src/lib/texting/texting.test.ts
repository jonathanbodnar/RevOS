/**
 * Texting end to end against an in-memory database (test-helpers/memory-db)
 * and a fake Telnyx: the queue's checks, delivery reports, replies, the web
 * and desk opt-ins, desk hooks, reminders and offers. Made-up clinics and
 * 555-01xx numbers only.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { prisma } from "../prisma";
import { decryptField } from "../encryption";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { telnyx, TelnyxError } from "../call-center/telnyx";
import {
  DISCLOSURE_VERSION,
  MARKETING_OPT_IN_CONFIRMATION,
  OPT_IN_CONFIRMATION,
  OPT_OUT_CONFIRMATION,
  VERBAL_OPT_IN_CONFIRMATION,
  VERBAL_OPT_IN_SCRIPT,
  VERBAL_SCRIPT_VERSION,
  defaultHelpText,
} from "../sms-program";
import { appointmentText } from "./desk-texts";
import { processQueue, queueText, setTextingDeps } from "./send";
import { handleMessagingEvent } from "./inbound";
import { deskConsent, runReminders, textsAfterMark, textsAfterOutcome } from "./appointments";
import { connectTexting, offerRecipients, queueOffers } from "./admin";
import { POST as consentPOST } from "../../app/api/public/sms-consent/route";

process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

const MODELS = ["smsMessage", "smsConsent", "callCenterSettings", "auditLog", "lead", "leadActivity", "clinic", "clinicPhoneNumber", "callRules", "clinicFlowSettings"];
const FROM = "+12145550100";
const PAT = "2145550123";
const INFO = { name: "Oak Clinic", address: "100 Main St, Dallas, TX 75201", phone: "(214) 555-0100", tz: "America/Chicago" };
// Thursday Dec 10, 2026, 2:30 PM Central.
const APPT = new Date("2026-12-10T20:30:00Z");

let clock: Date;
let sent: { from: string; to: string; text: string; messagingProfileId?: string | null }[];
let failNext: Error | null;
let db: MemoryDb;
let restorePrisma: () => void;
let restoreDeps: () => void;

function setup(settings: Record<string, unknown> = {}) {
  db = memoryDb(MODELS, {
    now: () => clock,
    seed: {
      clinic: [{ id: "clinic-a", name: "Oak Clinic", address: "100 Main St", city: "Dallas", state: "TX", zip: "75201", phone: "2145550111" }],
      clinicPhoneNumber: [{ id: "num-a", clinicId: "clinic-a", e164: FROM, isDefault: true }],
      callRules: [{ clinicId: "clinic-a", timezone: "America/Chicago" }],
      callCenterSettings: [{ id: "default", smsEnabled: true, smsFromNumber: FROM, telnyxMessagingProfileId: "mp-1", ...settings }],
      lead: [{ id: "lead-1", clinicId: "clinic-a", phone: PAT, stage: "booked", apptAt: APPT, firstName: "Pat" }],
    },
  });
}

beforeEach(() => {
  // Tuesday Dec 8, 2026, 11 AM Central / noon Eastern.
  clock = new Date("2026-12-08T17:00:00Z");
  sent = [];
  failNext = null;
  restorePrisma = isolatePrisma();
  restoreDeps = setTextingDeps({
    now: () => clock,
    send: async (i) => {
      if (failNext) {
        const e = failNext;
        failNext = null;
        throw e;
      }
      sent.push(i);
      return { id: `msg-${sent.length}` };
    },
  });
  setup();
});
afterEach(() => {
  mock.restoreAll();
  restoreDeps();
  restorePrisma();
});

const consent = (phone: string, o: Record<string, unknown>) =>
  db.tables.smsConsent.push({ phone, appointments: false, marketing: false, source: "web:/text-reminders", optedOutAt: null, updatedAt: clock, ...o });
const settings = (o: Record<string, unknown>) => Object.assign(db.tables.callCenterSettings[0], o);
const lead = (id = "lead-1") => db.tables.lead.find((l) => l.id === id)!;
const outbound = (where: Record<string, unknown> = {}) => db.rows("smsMessage", { direction: "out", ...where });
type AuditRow = Record<string, unknown> & { meta: any };
const audits = (action: string): AuditRow[] =>
  db.rows("auditLog", { action }).map((r) => Object.assign({}, r, { meta: JSON.parse(String(r.metadata ?? "{}")) }));
const minutes = (n: number) => (clock = new Date(clock.getTime() + n * 60_000));
const apptText = (kind: Parameters<typeof appointmentText>[0], at = APPT) => appointmentText(kind, INFO, at);
const remind = (o: Partial<Parameters<typeof queueText>[0]> = {}) =>
  queueText({ phone: PAT, kind: "appt_d1", body: apptText("appt_d1"), clinicId: "clinic-a", leadId: "lead-1", refAt: APPT, ...o });
let eventSeq = 0;
const inbound = (text: string, id = `in-${++eventSeq}`, from = `+1${PAT}`) =>
  handleMessagingEvent({ event_type: "message.received", payload: { id, direction: "inbound", text, from: { phone_number: from }, to: [{ phone_number: FROM }] } });

test("with texting off, every text is recorded as skipped and nothing is sent", async () => {
  settings({ smsEnabled: false });
  consent(PAT, { appointments: true });
  const r = await remind();
  assert.deepEqual([r.status, r.skipReason], ["skipped", "texting_off"]);
  assert.equal(sent.length, 0);
  assert.equal(outbound().length, 1);
  // A queued text from before it was switched off is skipped by the cron too.
  db.tables.smsMessage.push({ id: "old", phone: PAT, direction: "out", kind: "appt_booked", purpose: "appointments", body: "x", status: "queued", createdAt: clock, sendAfter: null, refAt: APPT, leadId: "lead-1", clinicId: "clinic-a" });
  const q = await processQueue();
  assert.deepEqual([q.due, q.skipped, q.sent], [1, 1, 0]);
  assert.equal(sent.length, 0);
  const skipped = audits("sms.skipped");
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].targetId, PAT);
  assert.equal(skipped[0].meta.skipReason, "texting_off");
});

test("appointment texts need appointment consent, go from the texting number, and keep the body encrypted", async () => {
  assert.equal((await remind()).skipReason, "no_consent");
  consent(PAT, { appointments: true });
  const r = await remind();
  assert.equal(r.status, "sent");
  assert.deepEqual(sent[0], { from: FROM, to: `+1${PAT}`, text: apptText("appt_d1"), messagingProfileId: "mp-1" });
  const row = db.tables.smsMessage.find((m) => m.id === r.id)!;
  assert.equal(row.telnyxMessageId, "msg-1");
  assert.ok(String(row.body).startsWith("enc:"), "body is encrypted at rest");
  assert.equal(decryptField(String(row.body)), apptText("appt_d1"));
  // The audit row says who it went to and that Telnyx took it, never what it said.
  const a = audits("sms.sent")[0];
  assert.equal(a.targetId, PAT);
  assert.deepEqual([a.meta.kind, a.meta.accepted, a.meta.messageId], ["appt_d1", true, "msg-1"]);
  assert.ok(!String(a.metadata).includes("Premier"));
  // The desk history gets a line.
  const act = db.rows("leadActivity", { leadId: "lead-1", kind: "sms" });
  assert.deepEqual(act.map((x) => [x.outcome, decryptField(String(x.note))]), [["sms_out", "Reminder, day before"]]);
  // After STOP: nothing more.
  db.tables.smsConsent[0].optedOutAt = clock;
  assert.equal((await remind()).skipReason, "opted_out");
  assert.equal(sent.length, 1);
});

test("a text Telnyx refuses is marked failed with its error", async () => {
  consent(PAT, { appointments: true });
  failNext = new TelnyxError("Invalid destination number", 422, "40310");
  const r = await remind();
  assert.equal(r.status, "failed");
  assert.match(String(db.tables.smsMessage[0].error), /Invalid destination number \(40310\)/);
  assert.deepEqual(audits("sms.failed").map((a) => [a.meta.accepted, a.meta.code]), [[false, "40310"]]);
});

test("quiet hours hold appointment texts until 8 AM clinic time; the opt-in confirmation goes any time", async () => {
  consent(PAT, { appointments: true });
  clock = new Date("2026-12-09T03:00:00Z"); // Tue 9 PM Central
  const r = await queueText({ phone: PAT, kind: "appt_booked", body: apptText("appt_booked"), clinicId: "clinic-a", leadId: "lead-1", refAt: APPT });
  assert.equal(r.status, "queued");
  assert.equal(r.sendAfter?.toISOString(), "2026-12-09T14:00:00.000Z");
  const optin = await queueText({ phone: PAT, kind: "optin_confirm", body: OPT_IN_CONFIRMATION });
  assert.equal(optin.status, "sent");
  clock = new Date("2026-12-09T13:00:00Z");
  assert.equal((await processQueue()).due, 0);
  clock = new Date("2026-12-09T14:00:00Z");
  assert.equal((await processQueue()).sent, 1);
  assert.deepEqual(sent.map((s) => s.text), [OPT_IN_CONFIRMATION, apptText("appt_booked")]);
});

test("a Florida number gets 3 automated texts in 24 hours; the 4th waits, keyword replies don't", async () => {
  const fl = "3055550123";
  db.tables.lead.push({ id: "lead-fl", clinicId: "clinic-a", phone: fl, stage: "booked", apptAt: APPT });
  consent(fl, { appointments: true });
  const send = () => queueText({ phone: fl, kind: "appt_booked", body: apptText("appt_booked"), clinicId: "clinic-a", leadId: "lead-fl", refAt: APPT });
  const first = clock;
  for (let i = 0; i < 3; i++) {
    assert.equal((await send()).status, "sent");
    minutes(10);
  }
  const held = await send();
  assert.equal(held.status, "queued");
  assert.equal(held.sendAfter?.toISOString(), new Date(first.getTime() + 86400_000 + 1000).toISOString());
  assert.equal((await queueText({ phone: fl, kind: "help", body: defaultHelpText() })).status, "sent");
  // A Texas number isn't capped.
  consent(PAT, { appointments: true });
  for (let i = 0; i < 4; i++) assert.equal((await remind({ kind: "appt_booked", body: apptText("appt_booked") })).status, "sent");
});

test("offers need offers switched on, web offers consent, the offers window and at most 4 a month", async () => {
  const offer = () => queueText({ phone: PAT, kind: "offer", body: "Premier Wellness: 20% off a scan. Reply STOP to opt out." });
  consent(PAT, { appointments: true, marketing: false });
  assert.equal((await offer()).skipReason, "marketing_off");
  settings({ marketingEnabled: true });
  assert.equal((await offer()).skipReason, "no_consent");
  db.tables.smsConsent[0].marketing = true;
  for (let i = 0; i < 4; i++) assert.equal((await offer()).status, "sent");
  assert.equal((await offer()).skipReason, "monthly_cap");
  // Next month the count starts again, but 9 AM Eastern is too early.
  clock = new Date("2027-01-04T14:00:00Z");
  const r = await offer();
  assert.deepEqual([r.status, r.sendAfter?.toISOString()], ["queued", "2027-01-04T16:00:00.000Z"]);
});

test("appointment texts about a time that passed or changed are skipped", async () => {
  consent(PAT, { appointments: true });
  assert.equal((await remind({ refAt: new Date(clock.getTime() - 60_000) })).skipReason, "appointment_passed");
  lead().apptAt = new Date("2026-12-11T20:30:00Z");
  assert.equal((await remind()).skipReason, "appointment_changed");
  lead().stage = "resched";
  assert.equal((await remind({ refAt: lead().apptAt as Date })).skipReason, "appointment_changed");
  assert.equal(sent.length, 0);
});

test("delivery reports move a text forward once", async () => {
  consent(PAT, { appointments: true });
  const a = await remind();
  const b = await remind();
  await handleMessagingEvent({ event_type: "message.sent", payload: { id: "msg-1" } });
  await handleMessagingEvent({ event_type: "message.finalized", payload: { id: "msg-1", to: [{ phone_number: `+1${PAT}`, status: "delivered" }] } });
  await handleMessagingEvent({ event_type: "message.finalized", payload: { id: "msg-1", to: [{ phone_number: `+1${PAT}`, status: "delivered" }] } });
  const fail = { event_type: "message.finalized", payload: { id: "msg-2", to: [{ status: "delivery_failed" }], errors: [{ code: "40008", title: "Undeliverable" }] } };
  await handleMessagingEvent(fail);
  await handleMessagingEvent(fail);
  // A late failure report can't undo a delivery.
  await handleMessagingEvent({ ...fail, payload: { ...fail.payload, id: "msg-1" } });
  const byId = (id: string) => db.tables.smsMessage.find((m) => m.id === id)!;
  assert.equal(byId(a.id).status, "delivered");
  assert.deepEqual([byId(b.id).status, byId(b.id).error], ["failed", "Undeliverable (40008)"]);
  assert.equal(audits("sms.delivery_failed").length, 1);
  // Unknown ids are ignored.
  await handleMessagingEvent({ event_type: "message.finalized", payload: { id: "nope", to: [{ status: "delivered" }] } });
});

test("STOP, then START, then HELP, then YES", async () => {
  consent(PAT, { appointments: true });
  await remind();
  await inbound("STOP");
  const c = () => db.tables.smsConsent[0];
  assert.ok(c().optedOutAt);
  assert.equal(c().appointments, true, "STOP keeps the flags");
  assert.equal(audits("sms_consent.opt_out")[0].meta.source, "sms:STOP");
  assert.deepEqual(outbound({ kind: "stop" }).map((m) => m.status), ["sent"]);
  assert.equal(sent.at(-1)!.text, OPT_OUT_CONFIRMATION);
  // A second STOP: no second confirmation.
  await inbound("stop");
  assert.equal(outbound({ kind: "stop" }).length, 1);
  assert.equal((await remind()).skipReason, "opted_out");

  await inbound("START");
  assert.equal(c().optedOutAt, null);
  assert.equal(sent.at(-1)!.text, OPT_IN_CONFIRMATION);
  assert.equal(audits("sms_consent.opt_in").at(-1)!.meta.source, "sms:START");

  await inbound("HELP");
  assert.equal(sent.at(-1)!.text, defaultHelpText());
  settings({ smsHelpText: "Premier Wellness: For help, call (214) 555-0100. Msg & data rates may apply. Reply STOP to opt out." });
  await inbound("info");
  assert.match(sent.at(-1)!.text, /call \(214\) 555-0100/);

  clock = new Date("2026-12-09T16:00:00Z");
  await inbound("Yes");
  assert.equal((lead().confirmedAt as Date).getTime(), clock.getTime());
  assert.ok(db.rows("leadActivity", { leadId: "lead-1", kind: "sms", outcome: "conf" }).length === 1);
  assert.equal(sent.at(-1)!.text, apptText("confirm_reply"));
  assert.match(sent.at(-1)!.text, /you're confirmed for Thursday, Dec 10 at 2:30 PM/);
  // Every incoming text is stored, encrypted.
  const ins = db.rows("smsMessage", { direction: "in" });
  assert.equal(ins.length, 6);
  assert.deepEqual(ins.map((m) => decryptField(String(m.body))), ["STOP", "stop", "START", "HELP", "info", "Yes"]);
  assert.deepEqual(db.rows("leadActivity", { leadId: "lead-1" }).map((x) => x.outcome), ["sms_out", "sms_stop", "sms_stop", "sms_start", "conf"]);
});

test("CANCEL on its own opts out; other texts go to the desk history", async () => {
  consent(PAT, { appointments: true });
  await inbound("Cancel my appointment please");
  assert.equal(db.tables.smsConsent[0].optedOutAt, null);
  const desk = db.rows("leadActivity", { leadId: "lead-1", outcome: "sms_in" });
  assert.equal(decryptField(String(desk[0].note)), "Cancel my appointment please");
  assert.equal(sent.length, 0, "no automatic answer");
  await inbound("CANCEL");
  assert.ok(db.tables.smsConsent[0].optedOutAt);
  assert.equal(sent.at(-1)!.text, OPT_OUT_CONFIRMATION);
});

test("YES with nothing to confirm goes to the desk, and a retried webhook is handled once", async () => {
  consent(PAT, { appointments: true });
  await inbound("YES", "dup-1");
  await inbound("YES", "dup-1");
  assert.equal(db.rows("smsMessage", { direction: "in" }).length, 1);
  assert.equal(lead().confirmedAt, null);
  assert.equal(db.rows("leadActivity", { outcome: "sms_in" }).length, 1);
  // A STOP delivered twice confirms once.
  await inbound("STOP", "dup-2");
  await inbound("STOP", "dup-2");
  assert.equal(outbound({ kind: "stop" }).length, 1);
  // A number we've never seen: stored, no lead to note it on.
  await inbound("hello", "in-x", "+12145550199");
  assert.equal(db.rows("smsMessage", { direction: "in", phone: "2145550199" }).length, 1);
});

test("reminders go once per appointment time, and again after it moves", async () => {
  consent(PAT, { appointments: true });
  db.tables.leadActivity.push({ id: "b1", leadId: "lead-1", clinicId: "clinic-a", day: "2026-12-01", kind: "fresh", outcome: "book", at: new Date("2026-12-01T16:00:00Z") });
  // Another booked lead without consent, and one booked an hour ago.
  db.tables.lead.push({ id: "lead-2", clinicId: "clinic-a", phone: "2145550124", stage: "booked", apptAt: APPT });
  db.tables.lead.push({ id: "lead-3", clinicId: "clinic-a", phone: "2145550125", stage: "booked", apptAt: new Date("2026-12-11T20:30:00Z") });
  consent("2145550125", { appointments: true });
  clock = new Date("2026-12-09T16:30:00Z"); // Wed 10:30 AM Central: d1 for lead-1, d2 for lead-3
  db.tables.leadActivity.push({ id: "b3", leadId: "lead-3", clinicId: "clinic-a", day: "2026-12-09", kind: "fresh", outcome: "book", at: new Date("2026-12-09T15:30:00Z") });
  const r1 = await runReminders();
  assert.deepEqual([r1.checked, r1.queued], [3, 1]);
  assert.deepEqual(outbound().map((m) => [m.leadId, m.kind, m.status]), [["lead-1", "appt_d1", "sent"]]);
  minutes(15);
  assert.equal((await runReminders()).queued, 0, "no second reminder for the same time");
  // Moved to later the same day: a fresh day-before reminder for the new time.
  lead().apptAt = new Date("2026-12-10T22:00:00Z");
  minutes(15);
  assert.equal((await runReminders()).queued, 1);
  assert.equal(sent.at(-1)!.text, appointmentText("appt_d1", INFO, new Date("2026-12-10T22:00:00Z")));
  // Texting off: nothing.
  settings({ smsEnabled: false });
  lead().apptAt = new Date("2026-12-10T23:00:00Z");
  const off = await runReminders();
  assert.deepEqual([off.texting, off.queued], ["off", 0]);
});

test("the web form sets consent to exactly the boxes checked and sends the opt-in confirmation", async () => {
  const post = (body: Record<string, unknown>, ip: string) =>
    consentPOST(
      new Request("http://localhost/api/public/sms-consent", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": ip },
        body: JSON.stringify({ firstName: "Pat", lastName: "Doe", phone: "(214) 555-0123", disclosureVersion: DISCLOSURE_VERSION, ...body }),
      }),
    );
  const yes = await post({ appointments: true, marketing: true }, "10.9.0.1");
  assert.deepEqual(await yes.json(), { ok: true, appointments: true, marketing: true, phone: "(214) 555-0123" });
  assert.deepEqual(
    db.tables.smsConsent.map((c) => [c.phone, c.appointments, c.marketing, c.source]),
    [[PAT, true, true, "web:/text-reminders"]],
  );
  assert.deepEqual(sent.map((s) => s.text), [OPT_IN_CONFIRMATION]);
  assert.equal(audits("sms_consent.opt_in").length, 1);
  // Both boxes unticked: both off, and no confirmation.
  assert.equal((await post({ appointments: false, marketing: false }, "10.9.0.2")).status, 200);
  assert.deepEqual([db.tables.smsConsent[0].appointments, db.tables.smsConsent[0].marketing], [false, false]);
  assert.equal(sent.length, 1);
  // A texting failure never fails the form.
  mock.method(prisma.smsConsent, "upsert", async () => {
    throw new Error("db hiccup");
  });
  const err = mock.method(console, "error", () => {});
  const r = await post({ appointments: true, marketing: false }, "10.9.0.3");
  assert.equal(r.status, 200);
  assert.equal(err.mock.callCount(), 1);
});

test("a spoken yes records the script, turns on appointment texts, and sends the confirmation that asks YES for offers", async () => {
  consent(PAT, { appointments: false, marketing: true, optedOutAt: new Date("2026-11-01T00:00:00Z") });
  const r = await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" });
  assert.equal(r?.status, "sent");
  const a = audits("sms_consent.opt_in")[0];
  assert.deepEqual([a.actorId, a.clinicId, a.targetType, a.targetId], ["agent-1", "clinic-a", "Phone", PAT]);
  assert.deepEqual(
    { source: a.meta.source, appointments: a.meta.appointments, marketing: a.meta.marketing, staffId: a.meta.staffId, leadId: a.meta.leadId, scriptVersion: a.meta.scriptVersion },
    { source: "desk:verbal", appointments: true, marketing: false, staffId: "agent-1", leadId: "lead-1", scriptVersion: VERBAL_SCRIPT_VERSION },
  );
  assert.equal(a.meta.script, VERBAL_OPT_IN_SCRIPT);
  assert.equal(a.meta.confirmation, VERBAL_OPT_IN_CONFIRMATION);
  // An old offers yes doesn't come back after a STOP: offers need a new YES.
  assert.deepEqual(
    [db.tables.smsConsent[0].appointments, db.tables.smsConsent[0].marketing, db.tables.smsConsent[0].optedOutAt, db.tables.smsConsent[0].source],
    [true, false, null, "desk:verbal"],
  );
  assert.deepEqual(db.rows("leadActivity", { leadId: "lead-1", outcome: "texts_ok" }).map((x) => x.userId), ["agent-1"]);
  assert.equal(sent[0].text, VERBAL_OPT_IN_CONFIRMATION);
  assert.deepEqual(outbound().map((m) => [m.kind, m.purpose]), [["optin_ask", "optin"]]);
});

test("double opt-in: YES to the confirmation after a spoken yes turns on offers, recorded, with the approved answer", async () => {
  await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" });
  const c = () => db.tables.smsConsent[0];
  assert.deepEqual([c().appointments, c().marketing], [true, false], "offers wait for the YES");
  minutes(5);
  await inbound("Yes", "yes-1");
  assert.deepEqual([c().appointments, c().marketing, c().source], [true, true, "sms:YES"]);
  const a = audits("sms_consent.opt_in").at(-1)!;
  assert.deepEqual(
    [a.targetId, a.clinicId, a.meta.source, a.meta.marketing, a.meta.doubleOptIn, a.meta.replyMessageId, a.meta.confirmation],
    [PAT, "clinic-a", "sms:YES", true, true, "yes-1", VERBAL_OPT_IN_CONFIRMATION],
  );
  assert.equal(a.meta.askMessageId, outbound({ kind: "optin_ask" })[0].id);
  assert.equal(sent.at(-1)!.text, MARKETING_OPT_IN_CONFIRMATION);
  assert.deepEqual(outbound({ kind: "marketing_confirm" }).map((m) => [m.purpose, m.status, m.leadId]), [["reply", "sent", "lead-1"]]);
  assert.equal(lead().confirmedAt ?? null, null, "this YES was about offers, not the appointment");
  // A second YES changes nothing and sends nothing.
  const before = sent.length;
  await inbound("YES", "yes-2");
  assert.equal(sent.length, before);
  assert.equal(audits("sms_consent.opt_in").length, 2);
});

test("YES after a later appointment reminder confirms the appointment; offers stay off. No YES after a STOP.", async () => {
  await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" });
  minutes(60);
  await remind();
  minutes(5);
  await inbound("YES");
  assert.equal(db.tables.smsConsent[0].marketing, false);
  assert.ok(lead().confirmedAt);
  assert.equal(sent.at(-1)!.text, apptText("confirm_reply"));

  // A number that asked to stop: the offers question can't be answered with YES.
  setup();
  sent = [];
  await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" });
  await inbound("STOP");
  await inbound("YES");
  assert.equal(db.tables.smsConsent[0].marketing, false);
  assert.equal(outbound({ kind: "marketing_confirm" }).length, 0);

  // More than 7 days later, a YES is just a text for the desk.
  setup();
  sent = [];
  await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" });
  minutes(8 * 24 * 60);
  await inbound("YES");
  assert.equal(db.tables.smsConsent[0].marketing, false);
  assert.ok(db.rows("leadActivity", { leadId: "lead-1", outcome: "sms_in" }).length >= 1);
});

test("a spoken yes that can't be recorded turns nothing on", async () => {
  mock.method(prisma.auditLog, "create", async () => {
    throw new Error("db down");
  });
  mock.method(console, "error", () => {});
  assert.equal(await deskConsent({ clinicId: "clinic-a", leadId: "lead-1", staffId: "agent-1", staffRole: "CALL_AGENT" }), null);
  assert.equal(db.tables.smsConsent.length, 0);
  assert.equal(sent.length, 0);
});

test("desk results text the patient: booked, moved, cancelled, and not reached on the day", async () => {
  consent(PAT, { appointments: true });
  const base = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT" };
  await textsAfterOutcome({ ...base, outcome: "book", apptBefore: null, apptAfter: APPT });
  assert.equal(sent.at(-1)!.text, apptText("appt_booked"));
  const later = new Date("2026-12-11T15:00:00Z");
  lead().apptAt = later;
  await textsAfterOutcome({ ...base, outcome: "resch", apptBefore: APPT, apptAfter: later });
  assert.equal(sent.at(-1)!.text, appointmentText("appt_moved", INFO, later));
  // Saving the same time again sends nothing; a new time sends "moved".
  await textsAfterMark({ ...base, action: "appt", apptBefore: later, apptAfter: later });
  assert.equal(sent.length, 2);
  // Cancelled: the text names the time that was cancelled.
  Object.assign(lead(), { stage: "resched", apptAt: null });
  await textsAfterOutcome({ ...base, outcome: "cancel", apptBefore: later, apptAfter: null });
  assert.equal(sent.at(-1)!.text, appointmentText("appt_cancelled", INFO, later));
  await textsAfterMark({ ...base, action: "mark", mark: "cancelled", apptBefore: later, apptAfter: null });
  assert.equal(outbound({ kind: "appt_cancelled" }).length, 2);
  assert.ok(outbound().every((m) => m.sentById === "agent-1"));
});

test("not reached on the morning of: texted instead of the front desk, only with consent", async () => {
  clock = new Date("2026-12-10T15:00:00Z"); // 9 AM on the day
  Object.assign(lead(), { needsTextDay: "2026-12-10" });
  const base = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "cna", touch: "d0", apptBefore: APPT, apptAfter: APPT };
  const none = await textsAfterOutcome(base);
  assert.deepEqual(none, {});
  assert.equal(lead().needsTextDay, "2026-12-10", "no consent: stays on the front-desk list");
  assert.equal(outbound().length, 0);
  consent(PAT, { appointments: true });
  const r = await textsAfterOutcome(base);
  assert.match(String(r.replace), /texted them instead/);
  assert.equal(lead().needsTextDay, null);
  assert.equal(sent.at(-1)!.text, apptText("appt_missed"));
  assert.match(sent.at(-1)!.text, /^Premier Wellness: We tried to reach you about your appointment today at 2:30 PM/);
});

test("ticking the script box on a booking records consent before the booked text", async () => {
  const r = await textsAfterOutcome({ clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "book", textsOk: true, apptBefore: null, apptAfter: APPT });
  assert.equal(r.append, "Texts on.");
  assert.deepEqual(sent.map((s) => s.text), [VERBAL_OPT_IN_CONFIRMATION, apptText("appt_booked")]);
  // Texting errors never reach the desk.
  mock.method(prisma.clinic, "findUnique", async () => {
    throw new Error("db down");
  });
  mock.method(console, "error", () => {});
  const again = await textsAfterOutcome({ clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "book", apptBefore: null, apptAfter: APPT });
  assert.deepEqual(again, {});
});

test("offers go only to people with web offers consent, under the monthly cap", async () => {
  consent("2145550131", { marketing: true });
  consent("2145550132", { marketing: true, optedOutAt: clock });
  consent("2145550133", { appointments: true });
  consent("2145550134", { marketing: true });
  for (let i = 0; i < 4; i++) {
    db.tables.smsMessage.push({ id: `o${i}`, phone: "2145550134", direction: "out", kind: "offer", purpose: "marketing", body: "x", status: "delivered", createdAt: clock });
  }
  assert.deepEqual(await offerRecipients(), ["2145550131"]);
  const body = "Premier Wellness: 20% off a scan this week. Reply STOP to opt out.";
  assert.equal((await queueOffers(body, "admin-1")).ok, false, "offers off");
  settings({ marketingEnabled: true });
  const bad = await queueOffers("Premier Wellness: Ask about Ozempic. Reply STOP to opt out.", "admin-1");
  assert.ok(!bad.ok && /drug/.test(bad.error));
  const ok = await queueOffers(body, "admin-1");
  assert.deepEqual(ok, { ok: true, queued: 1 });
  const q = outbound({ kind: "offer", status: "queued" });
  assert.deepEqual(q.map((m) => [m.phone, m.purpose, m.sentById, decryptField(String(m.body))]), [["2145550131", "marketing", "admin-1", body]]);
  assert.equal((await processQueue()).sent, 1);
});

test("connecting texting re-points the number's messaging profile, or creates one and assigns the number", async () => {
  const calls: string[] = [];
  let profile: string | null = "mp-9";
  mock.method(telnyx, "findNumber", async (e164: string) => ({ id: "pn-1", phone_number: e164, messaging_profile_id: profile }));
  mock.method(telnyx, "updateMessagingProfile", async (id: string, i: { webhookUrl: string }) => {
    calls.push(`update ${id} ${i.webhookUrl}`);
    return { id };
  });
  mock.method(telnyx, "createMessagingProfile", async (i: { name: string; webhookUrl: string }) => {
    calls.push(`create ${i.name} ${i.webhookUrl}`);
    return { id: "mp-new" };
  });
  mock.method(telnyx, "assignMessagingProfile", async (numberId: string, profileId: string) => {
    calls.push(`assign ${numberId} ${profileId}`);
    return { id: numberId };
  });
  const hook = "https://revosportal.com/api/webhooks/telnyx";
  assert.deepEqual(await connectTexting("https://revosportal.com/"), { profileId: "mp-9", created: false, webhookUrl: hook });
  profile = null;
  assert.deepEqual(await connectTexting("https://revosportal.com"), { profileId: "mp-new", created: true, webhookUrl: hook });
  assert.deepEqual(calls, [`update mp-9 ${hook}`, `create RevOS texting ${hook}`, "assign pn-1 mp-new"]);
  assert.equal(db.tables.callCenterSettings[0].telnyxMessagingProfileId, "mp-new");
  await assert.rejects(connectTexting("http://localhost:3000"), /https/);
  settings({ smsFromNumber: null });
  await assert.rejects(connectTexting("https://revosportal.com"), /Pick the number/);
});


test("status texts: each goes only while switched on, in the saved wording, and no-answer at most once a week", async () => {
  consent(PAT, { appointments: true, marketing: true });
  settings({ marketingEnabled: true });
  const base = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT" };
  // Off by default: call back, no answer and not interested send nothing.
  Object.assign(lead(), { stage: "cycle" });
  await textsAfterOutcome({ ...base, outcome: "na", apptBefore: null, apptAfter: null });
  assert.equal(outbound().length, 0);

  settings({ statusTextsJson: JSON.stringify({ na: true, cb: true, ni: true, book: false }) });
  await textsAfterOutcome({ ...base, outcome: "na", apptBefore: null, apptAfter: null });
  assert.match(sent.at(-1)!.text, /^Premier Wellness: Hi .*we tried to reach you about your consultation at Oak Clinic\. Call \(214\) 555-0100 or reply here/);
  // A second no answer the same week: nothing more.
  await textsAfterOutcome({ ...base, outcome: "vm", apptBefore: null, apptAfter: null });
  assert.equal(outbound({ kind: "status_noanswer" }).length, 1);

  // Call back: the time we'll call, in the clinic's zone.
  Object.assign(lead(), { stage: "nurture", callbackAt: new Date("2026-12-11T16:00:00Z") });
  await textsAfterOutcome({ ...base, outcome: "cb", apptBefore: null, apptAfter: null });
  assert.match(sent.at(-1)!.text, /call you back on Friday, Dec 11 at 10:00 AM/);

  // Booked switched off: nothing, even with consent.
  const before = sent.length;
  await textsAfterOutcome({ ...base, outcome: "book", apptBefore: null, apptAfter: APPT });
  assert.equal(sent.length, before);

  // Saved wording is used for every clinic.
  settings({ statusTextsJson: JSON.stringify({ ni: true }), deskTemplatesJson: JSON.stringify({ status_notinterested: "Premier Wellness: Thanks {{firstName}}. Call {{clinicPhone}} anytime. Reply STOP to opt out." }) });
  Object.assign(lead(), { stage: "lost", firstName: "Pat Smith" });
  await textsAfterOutcome({ ...base, outcome: "ni", apptBefore: null, apptAfter: null });
  assert.equal(sent.at(-1)!.text, "Premier Wellness: Thanks Pat. Call (214) 555-0100 anytime. Reply STOP to opt out.");
});

test("no-answer and not-interested texts are offers: they need offers consent and offers on", async () => {
  consent(PAT, { appointments: true });
  settings({ statusTextsJson: JSON.stringify({ na: true }) });
  Object.assign(lead(), { stage: "cycle" });
  await textsAfterOutcome({ clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "na", apptBefore: null, apptAfter: null });
  assert.equal(sent.length, 0);
  assert.equal(outbound({ kind: "status_noanswer" })[0].status, "skipped");
});

test("the appointment wording saved on the Texting page is what goes out, for every clinic", async () => {
  consent(PAT, { appointments: true });
  settings({
    deskTemplatesJson: JSON.stringify({
      appt_booked: "Premier Wellness: {{firstName}}, you're set at {{clinic}} on {{day}}, {{date}} at {{time}}. Call {{clinicPhone}} with questions. Reply STOP to opt out.",
    }),
  });
  Object.assign(lead(), { firstName: "Jordan" });
  await textsAfterOutcome({ clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "book", apptBefore: null, apptAfter: APPT });
  assert.equal(sent.at(-1)!.text, "Premier Wellness: Jordan, you're set at Oak Clinic on Thursday, Dec 10 at 2:30 PM. Call (214) 555-0100 with questions. Reply STOP to opt out.");
});

test("no follow-up text after a double-dial's first voicemail, or after 'Didn't ask to be contacted'", async () => {
  consent(PAT, { appointments: true, marketing: true });
  settings({ marketingEnabled: true, statusTextsJson: JSON.stringify({ na: true, ni: true }) });
  const base = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", apptBefore: null, apptAfter: null };
  Object.assign(lead(), { stage: "cycle" });
  await textsAfterOutcome({ ...base, outcome: "vm", redialNext: true });
  assert.equal(outbound().length, 0);
  Object.assign(lead(), { stage: "lost" });
  await textsAfterOutcome({ ...base, outcome: "ni", reason: "Didn't ask to be contacted" });
  assert.equal(outbound().length, 0);
  assert.ok(audits("sms.status_text_held").length >= 1);
});

test("a status text held for quiet hours isn't sent once their status changed", async () => {
  clock = new Date("2026-12-09T03:30:00Z"); // 9:30 PM Central: offers wait for the morning
  consent(PAT, { appointments: true, marketing: true });
  settings({ marketingEnabled: true, statusTextsJson: JSON.stringify({ na: true }) });
  Object.assign(lead(), { stage: "cycle" });
  await textsAfterOutcome({ clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", outcome: "na", apptBefore: null, apptAfter: null });
  assert.equal(outbound({ kind: "status_noanswer" })[0].status, "queued");
  // They called back and booked before morning.
  Object.assign(lead(), { stage: "booked", apptAt: APPT });
  clock = new Date("2026-12-09T17:00:00Z");
  await processQueue();
  const row = outbound({ kind: "status_noanswer" })[0];
  assert.equal(row.status, "skipped");
  assert.equal(row.skipReason, "status_changed");
  assert.equal(sent.length, 0);
});
