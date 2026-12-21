/**
 * Text wording and reply keywords (src/lib/texting/messages.ts). Pure: no
 * database. Made-up clinics and 555-01xx numbers only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDayPlan, dayStats, touchFor, type QueueLead } from "../call-center/queue";
import { DEFAULT_RULES } from "../call-center/rules";
import {
  BRAND,
  MARKETING_OPT_IN_CONFIRMATION,
  OPT_IN_CONFIRMATION,
  OPT_OUT_CONFIRMATION,
  VERBAL_OPT_IN_CONFIRMATION,
  VERBAL_OPT_IN_SCRIPT,
  defaultHelpText,
} from "../sms-program";
import {
  MAX_TEXT_LENGTH,
  OUT_KINDS,
  TEST_TEXT,
  addressLine,
  apptParts,
  classifyReply,
  offerChecks,
  offerProblems,
  plainText,
  textProblems,
  textsLabel,
  textsState,
  type ClinicTextInfo,
  type OutKind,
} from "./messages";
import { appointmentText, DEFAULT_DESK_TEXTS, DESK_TEXT_KEYS, deskTextValues, renderDeskText, type ApptTextKind } from "./desk-texts";
import { DEFAULT_TEMPLATES, SAMPLE_VALUES, TEMPLATE_KEYS, TEMPLATE_KIND, renderTemplate } from "../flows/templates";

const SHORT: ClinicTextInfo = { name: "Oak Clinic", address: "100 Main St, Dallas, TX 75201", phone: "(214) 555-0100", tz: "America/Chicago" };
const LONG: ClinicTextInfo = {
  name: "The Very Long Named Wellness and Aesthetics Center of North Texas at Preston Hollow Village",
  address: "12345 Northwest Highway Suite 1000, Building C, Second Floor, Dallas, TX 75220",
  phone: "(214) 555-0199",
  tz: "America/Chicago",
};
const NO_PHONE: ClinicTextInfo = { name: "Oak Clinic", address: null, phone: null, tz: "America/New_York" };
// Tuesday Dec 8, 2026, 2:30 PM Central.
const APPT = new Date("2026-12-08T20:30:00Z");
const APPT_KINDS: ApptTextKind[] = ["appt_booked", "appt_d2", "appt_d1", "appt_d0", "appt_missed", "appt_moved", "appt_cancelled", "confirm_reply"];

/** Every text RevOS writes, for one clinic. */
function allTexts(info: ClinicTextInfo): [OutKind, string][] {
  return [
    ["optin_confirm", OPT_IN_CONFIRMATION],
    ["optin_ask", VERBAL_OPT_IN_CONFIRMATION],
    ["marketing_confirm", MARKETING_OPT_IN_CONFIRMATION],
    ["start", OPT_IN_CONFIRMATION],
    ["stop", OPT_OUT_CONFIRMATION],
    ["help", defaultHelpText()],
    ["test", TEST_TEXT],
    ...APPT_KINDS.map((k) => [k, appointmentText(k, info, APPT)] as [OutKind, string]),
    // The desk's status texts (desk-texts.ts), with a long first name.
    ...DESK_TEXT_KEYS.filter((k) => k.startsWith("status_")).map(
      (k) => [k, renderDeskText(DEFAULT_DESK_TEXTS[k], deskTextValues(info, APPT, "Alexandria"))] as [OutKind, string],
    ),
    // The flows' default wording (src/lib/flows/templates.ts), with this clinic's name.
    ...TEMPLATE_KEYS.map(
      (k) => [TEMPLATE_KIND[k], renderTemplate(DEFAULT_TEMPLATES[k], { ...SAMPLE_VALUES, clinic: info.name, clinicPhone: info.phone ?? "" })] as [OutKind, string],
    ),
  ];
}

test("every kind of text follows the house rules, even for a long clinic name and address", () => {
  for (const info of [SHORT, LONG, NO_PHONE]) {
    const texts = allTexts(info);
    // Every outgoing kind except offers (written by a person, checked separately) is covered.
    assert.deepEqual(new Set(texts.map(([k]) => k)), new Set(OUT_KINDS.filter((k) => k !== "offer")));
    for (const [kind, body] of texts) {
      assert.deepEqual(textProblems(body, kind), [], `${kind} for ${info.name}: ${body}`);
      assert.ok(body.startsWith(`${BRAND}:`), kind);
      assert.ok(body.length <= MAX_TEXT_LENGTH, `${kind} is ${body.length}`);
      assert.ok(!/reply cancel/i.test(body), kind);
    }
  }
});

test("the approved wording is used exactly", () => {
  assert.equal(
    OPT_IN_CONFIRMATION,
    "Premier Wellness: You're now subscribed to our texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help. Reply STOP to opt out.",
  );
  assert.equal(OPT_OUT_CONFIRMATION, "Premier Wellness: You have been unsubscribed and will receive no further messages. Reply START to resubscribe.");
  assert.equal(
    appointmentText("appt_booked", SHORT, APPT),
    "Premier Wellness: Your appointment at Oak Clinic is booked for Tuesday, Dec 8 at 2:30 PM. Address: 100 Main St, Dallas, TX 75201. Questions? Call (214) 555-0100. Reply STOP to opt out.",
  );
  assert.equal(
    appointmentText("appt_d1", SHORT, APPT),
    "Premier Wellness: Reminder, you have an appointment at Oak Clinic tomorrow, Dec 8 at 2:30 PM. Reply YES to confirm or call (214) 555-0100 to reschedule. Reply STOP to opt out.",
  );
  assert.equal(
    appointmentText("appt_d2", SHORT, APPT),
    "Premier Wellness: Reminder, you have an appointment at Oak Clinic on Tuesday, Dec 8 at 2:30 PM. Reply YES to confirm or call (214) 555-0100 to reschedule. Reply STOP to opt out.",
  );
  assert.equal(
    appointmentText("appt_d0", SHORT, APPT),
    "Premier Wellness: See you today at 2:30 PM at Oak Clinic. Reply YES to confirm or call (214) 555-0100 to reschedule. Reply STOP to opt out.",
  );
  assert.equal(
    appointmentText("appt_moved", SHORT, APPT),
    "Premier Wellness: Your appointment at Oak Clinic has been moved to Tuesday, Dec 8 at 2:30 PM. Questions? Call (214) 555-0100. Reply STOP to opt out.",
  );
  assert.match(appointmentText("appt_missed", SHORT, APPT), /^Premier Wellness: We tried to reach you about your appointment today at 2:30 PM at Oak Clinic\./);
  // No address: the Address sentence is left out.
  assert.ok(!appointmentText("appt_booked", NO_PHONE, APPT).includes("Address"));
  // Too long with the address: the address goes first, then the name is trimmed.
  const huge = { ...LONG, address: `${LONG.address}, Medical Plaza East Tower, Attn Front Desk` };
  const withAddress = `${LONG.name} ${huge.address}`;
  assert.ok(withAddress.length > 150);
  const long = appointmentText("appt_booked", huge, APPT);
  assert.ok(long.length <= MAX_TEXT_LENGTH && !long.includes("Address"), long);
  const name = appointmentText("appt_d1", { ...LONG, name: LONG.name.repeat(3) }, APPT);
  assert.ok(name.length <= MAX_TEXT_LENGTH && name.endsWith("Reply STOP to opt out."), name);
});

test("the spoken script and its two texts are Telnyx's verbal marketing template (double opt-in), filled in", () => {
  assert.equal(
    VERBAL_OPT_IN_SCRIPT,
    "Would you like to sign up for SMS notifications from Premier Wellness so we can send you appointment confirmations, reminders and offers? " +
      "By providing your phone number, you agree to receive SMS appointment confirmations, reminders and marketing messages from Premier Wellness. " +
      "Message frequency may vary. Standard Message and Data Rates may apply. Reply STOP to opt out. Reply HELP for help. " +
      "We will not share mobile information with third parties for promotional or marketing purposes. " +
      "Consent is not a condition of purchase. Do you agree?",
  );
  assert.equal(
    VERBAL_OPT_IN_CONFIRMATION,
    "Premier Wellness: You have agreed to receive SMS updates from Premier Wellness. Msg freq may vary. Std msg & data rates apply. " +
      "Reply STOP to opt out, HELP for help. To confirm you also want to receive marketing messages please reply YES",
  );
  assert.equal(
    MARKETING_OPT_IN_CONFIRMATION,
    "Premier Wellness: Thanks, you've now been subscribed to SMS notifications, including promotions from Premier Wellness. " +
      "Msg frequency varies. Msg&data rates may apply. Reply STOP to unsubscribe or HELP for help.",
  );
});

test("times are the clinic's, across a DST change, in plain characters", () => {
  // Nov 1, 2026 is the fall-back day: 9:00 AM Central is 15:00 UTC after it, 14:00 UTC before.
  assert.deepEqual(apptParts(new Date("2026-10-31T14:00:00Z"), "America/Chicago"), { day: "Saturday", date: "Oct 31", time: "9:00 AM" });
  assert.deepEqual(apptParts(new Date("2026-11-02T15:00:00Z"), "America/Chicago"), { day: "Monday", date: "Nov 2", time: "9:00 AM" });
  assert.deepEqual(apptParts(new Date("2026-12-08T05:05:00Z"), "America/Los_Angeles"), { day: "Monday", date: "Dec 7", time: "9:05 PM" });
  assert.equal(apptParts(new Date("2026-12-08T18:00:00Z"), "America/New_York").time, "1:00 PM");
  assert.equal(apptParts(new Date("2026-12-08T17:00:00Z"), "America/New_York").time, "12:00 PM");
});

test("clinic names and addresses are made plain before they go in a text", () => {
  assert.equal(plainText("St. Mary’s “Wellness” – Café Spa"), `St. Mary's "Wellness" - Cafe Spa`);
  assert.equal(addressLine({ address: "100 Main St.", city: "Dallas", state: "TX", zip: "75201" }), "100 Main St, Dallas, TX 75201");
  assert.equal(addressLine({ address: "  ", city: "Dallas" }), null);
  assert.equal(addressLine({ address: "100 Main St, Dallas, TX", city: "Dallas", state: "TX" }), "100 Main St, Dallas, TX");
  const t = appointmentText("appt_booked", { ...SHORT, name: "St. Mary’s Clinic" }, APPT);
  assert.ok(t.includes("St. Mary's Clinic") && plainText(t) === t);
});

test("replies: opt-out, opt-in, help and YES words", () => {
  for (const w of ["STOP", "stop", "Stop.", " STOP! ", "STOPALL", "stop all", "UNSUBSCRIBE", "CANCEL", "cancel", "END", "QUIT", "OPTOUT", "opt out", "opt-out", "REVOKE"]) {
    assert.equal(classifyReply(w), "stop", w);
  }
  // Short messages that clearly say stop.
  for (const w of ["Stop texting me", "please unsubscribe", "STOP please", "please opt out"]) assert.equal(classifyReply(w), "stop", w);
  // CANCEL, END and QUIT inside a sentence go to the desk (a person reads it).
  for (const w of ["Cancel my appointment", "I need to cancel", "Can I end early", "I quit smoking"]) assert.equal(classifyReply(w), null, w);
  for (const w of ["START", "start", "UNSTOP"]) assert.equal(classifyReply(w), "start", w);
  for (const w of ["HELP", "help", "INFO", "Info?"]) assert.equal(classifyReply(w), "help", w);
  for (const w of ["YES", "yes", "Y", "y", "Yes!", "CONFIRM", "confirm."]) assert.equal(classifyReply(w), "yes", w);
  // YES is never an opt-in.
  assert.notEqual(classifyReply("YES"), "start");
  for (const w of ["", "   ", "👍", "Running 10 min late", "yes please call me"]) assert.equal(classifyReply(w), null, w);
});

test("offers are checked for the brand, STOP line, length, links, drugs and weight-loss claims", () => {
  const good = "Premier Wellness: 20% off a body scan this week. Call us to book. Reply STOP to opt out.";
  assert.deepEqual(offerProblems(good), []);
  const bad: [string, string][] = [
    ["20% off this week. Reply STOP to opt out.", "brand"],
    ["Premier Wellness: 20% off this week.", "stop"],
    [`Premier Wellness: ${"x".repeat(300)} Reply STOP to opt out.`, "length"],
    ["Premier Wellness: Book at bit.ly/abc today. Reply STOP to opt out.", "shortener"],
    ["Premier Wellness: See tinyurl.com/x. Reply STOP to opt out.", "shortener"],
    ["Premier Wellness: Go to t.co/x. Reply STOP to opt out.", "shortener"],
    ["Premier Wellness: Ask about semaglutide. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: Tirzepatide is here. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: GLP-1 program now open. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: Ozempic, Wegovy, Mounjaro, Zepbound. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: Lose 30 lbs by summer. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: You could lose up to 20 pounds. Reply STOP to opt out.", "drugs"],
    ["Premier Wellness: Reply CANCEL to skip. Reply STOP to opt out.", "cancel"],
    ["Premier Wellness: Big news 🎉 Reply STOP to opt out.", "plain"],
  ];
  for (const [body, key] of bad) {
    const failed = offerChecks(body).filter((c) => !c.ok).map((c) => c.key);
    assert.ok(failed.includes(key), `${key}: ${body} → ${failed.join(",")}`);
  }
});

test("the desk's Texts fact says how they agreed, or that they stopped", () => {
  const at = new Date("2026-12-02T18:00:00Z");
  const row = (o: Partial<{ appointments: boolean; marketing: boolean; source: string; optedOutAt: Date | null }>) =>
    textsState({ appointments: false, marketing: false, source: "web:/text-reminders", optedOutAt: null, updatedAt: at, ...o });
  assert.equal(textsLabel(row({ appointments: true }), "America/Chicago"), "on (web form 12/2)");
  assert.equal(textsLabel(row({ appointments: true, source: "desk:verbal" }), "America/Chicago"), "on (agreed by phone)");
  assert.equal(textsLabel(row({ appointments: true, source: "sms:START" }), "America/Chicago"), "on (replied START)");
  assert.equal(textsLabel(row({ appointments: true, optedOutAt: at }), "America/Chicago"), "off (replied STOP)");
  assert.equal(textsLabel(row({ marketing: true }), "America/Chicago"), "offers only (web form 12/2)");
  assert.equal(textsLabel(row({}), "America/Chicago"), "no consent");
  assert.equal(textsLabel(textsState(null), "America/Chicago"), "no consent");
});

test("texts in a lead's history don't count as dials in the day's tally", () => {
  const at = new Date("2026-12-08T17:00:00Z");
  const stats = dayStats([
    { leadId: "a", kind: "fresh", outcome: "na", touch: null, at },
    { leadId: "a", kind: "sms", outcome: "sms_out", touch: null, at },
    { leadId: "b", kind: "sms", outcome: "sms_in", touch: null, at },
    { leadId: "b", kind: "sms", outcome: "conf", touch: null, at },
    { leadId: "b", kind: "mark", outcome: "texts_ok", touch: null, at },
  ]);
  assert.deepEqual([stats.dials, stats.people, stats.confirms], [1, 1, 0]);
  // The same tally without the text rows.
  assert.deepEqual(stats, dayStats([{ leadId: "a", kind: "fresh", outcome: "na", touch: null, at }]));
});

test("a YES by text stops the confirmation calls, and text rows never tick off the day's list", () => {
  // Wednesday Dec 9, 11 AM Central; the appointment is Thursday at 2:30 PM.
  const now = new Date("2026-12-09T17:00:00Z");
  const rules = { ...DEFAULT_RULES, timezone: "America/Chicago" };
  const lead: QueueLead = {
    id: "a", stage: "booked", priority: false, attempts: 0, lastAttemptDay: null, nextDueDay: null, callbackAt: null,
    apptAt: new Date("2026-12-10T20:30:00Z"), confirm48Day: null, confirm24Day: null, confirmDayOfDay: null,
    confirmedAt: null, skippedAt: null, createdAt: new Date("2026-12-01T00:00:00Z"), claimedById: null, claimedUntil: null,
  };
  assert.equal(touchFor(lead, "2026-12-09", rules, now), "d1");
  // A text row today (even outcome "conf") doesn't mark the confirmation call done...
  const sms = [{ leadId: "a", kind: "sms", outcome: "conf", touch: null, at: now }];
  const plan = buildDayPlan({ leads: [lead], activities: sms, rules, day: "2026-12-09", now });
  assert.deepEqual(plan.sections.map((s) => [s.kind, s.done, s.total]), [["confirm", 0, 1]]);
  // ...it's confirmedAt (set by the YES) that takes them off the list.
  const confirmed = { ...lead, confirmedAt: now };
  assert.equal(touchFor(confirmed, "2026-12-09", rules, now), null);
  assert.equal(buildDayPlan({ leads: [confirmed], activities: sms, rules, day: "2026-12-09", now }).total, 0);
});
