/**
 * When texts may go (src/lib/texting/schedule.ts): consent, quiet hours, the
 * Florida/Oklahoma cap, the offers month, reminder timing. Pure.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTINENTAL_ZONES,
  capHoldUntil,
  consentBlock,
  marketingMonthStart,
  marketingZones,
  nextWindowOpen,
  quietHoursUntil,
  reminderDue,
  windowOpen,
} from "./schedule";

const iso = (d: Date | null) => d?.toISOString() ?? null;
const TX = "2145550123";
const FL = "3055550123";
const OK = "9185550123";
const HI = "8085550123";
const AK = "9075550123";

test("consent: appointment texts need appointment consent; offers need web offers consent and offers on", () => {
  const yes = { appointments: true, marketing: false, optedOutAt: null };
  const both = { appointments: true, marketing: true, optedOutAt: null };
  const stopped = { appointments: true, marketing: true, optedOutAt: new Date() };
  assert.equal(consentBlock("appointments", "appt_d1", yes, false), null);
  assert.equal(consentBlock("appointments", "appt_d1", null, false), "no_consent");
  assert.equal(consentBlock("appointments", "appt_d1", { ...yes, appointments: false, marketing: true }, true), "no_consent");
  assert.equal(consentBlock("appointments", "appt_d1", stopped, true), "opted_out");
  assert.equal(consentBlock("marketing", "offer", both, false), "marketing_off");
  assert.equal(consentBlock("marketing", "offer", yes, true), "no_consent");
  assert.equal(consentBlock("marketing", "offer", both, true), null);
  assert.equal(consentBlock("marketing", "offer", stopped, true), "opted_out");
  // Replies, opt-in confirmations and tests only need "not opted out".
  assert.equal(consentBlock("optin", "optin_confirm", null, false), null);
  assert.equal(consentBlock("test", "test", null, false), null);
  assert.equal(consentBlock("reply", "confirm_reply", stopped, false), "opted_out");
  assert.equal(consentBlock("reply", "start", stopped, false), "opted_out");
  // The STOP confirmation and HELP go even to someone who opted out.
  assert.equal(consentBlock("reply", "stop", stopped, false), null);
  assert.equal(consentBlock("reply", "help", stopped, false), null);
});

test("appointment texts: 8 AM to 8 PM clinic time, held to the next 8 AM", () => {
  const tz = "America/Chicago";
  // 7:30 AM Central (CST) on Dec 8 → hold to 8:00 the same day.
  assert.equal(iso(quietHoursUntil(new Date("2026-12-08T13:30:00Z"), "appointments", tz, TX)), "2026-12-08T14:00:00.000Z");
  assert.equal(quietHoursUntil(new Date("2026-12-08T14:00:00Z"), "appointments", tz, TX), null);
  assert.equal(quietHoursUntil(new Date("2026-12-09T01:59:00Z"), "appointments", tz, TX), null); // 7:59 PM
  // 8:00 PM → next morning.
  assert.equal(iso(quietHoursUntil(new Date("2026-12-09T02:00:00Z"), "appointments", tz, TX)), "2026-12-09T14:00:00.000Z");
  // Replies, opt-in confirmations and tests go any time.
  for (const p of ["reply", "optin", "test"] as const) assert.equal(quietHoursUntil(new Date("2026-12-09T08:00:00Z"), p, tz, TX), null);
});

test("quiet hours across DST: the hold lands on 8 AM local on both sides", () => {
  const tz = "America/Chicago";
  // 9 PM Saturday Oct 31 (CDT) → 8 AM Sunday Nov 1, which is CST (14:00 UTC).
  assert.equal(iso(quietHoursUntil(new Date("2026-11-01T02:00:00Z"), "appointments", tz, TX)), "2026-11-01T14:00:00.000Z");
  // 9 PM Saturday Mar 13, 2027 (CST) → 8 AM Sunday Mar 14, which is CDT (13:00 UTC).
  assert.equal(iso(quietHoursUntil(new Date("2027-03-14T03:00:00Z"), "appointments", tz, TX)), "2027-03-14T13:00:00.000Z");
});

test("offers: 8 AM to 8 PM in every continental zone, i.e. 11 AM to 8 PM Eastern", () => {
  // Winter (EST, UTC-5): 11 AM Eastern = 16:00 UTC, 8 PM Eastern = 01:00 UTC.
  assert.equal(iso(quietHoursUntil(new Date("2026-12-08T15:30:00Z"), "marketing", "America/Chicago", TX)), "2026-12-08T16:00:00.000Z");
  assert.equal(quietHoursUntil(new Date("2026-12-08T16:00:00Z"), "marketing", "America/Chicago", TX), null);
  assert.equal(quietHoursUntil(new Date("2026-12-09T00:59:00Z"), "marketing", "America/Chicago", TX), null);
  assert.equal(iso(quietHoursUntil(new Date("2026-12-09T01:00:00Z"), "marketing", "America/Chicago", TX)), "2026-12-09T16:00:00.000Z");
  // Summer (EDT, UTC-4): the window is 15:00–00:00 UTC.
  assert.equal(quietHoursUntil(new Date("2026-07-08T15:00:00Z"), "marketing", "America/Chicago", TX), null);
  assert.equal(iso(quietHoursUntil(new Date("2026-07-08T14:59:00Z"), "marketing", "America/Chicago", TX)), "2026-07-08T15:00:00.000Z");
  // The DST edge: 10:30 AM Eastern on Monday Nov 2 (now EST) is too early.
  assert.equal(iso(quietHoursUntil(new Date("2026-11-02T15:30:00Z"), "marketing", "America/Chicago", TX)), "2026-11-02T16:00:00.000Z");
  // ... while the same UTC time on Friday Oct 30 (EDT) is 11:30 AM: fine.
  assert.equal(quietHoursUntil(new Date("2026-10-30T15:30:00Z"), "marketing", "America/Chicago", TX), null);
  assert.deepEqual(marketingZones(TX), CONTINENTAL_ZONES);
});

test("offers to 808 and 907 numbers also wait for Hawaii and Alaska mornings", () => {
  assert.ok(marketingZones(HI).includes("Pacific/Honolulu"));
  assert.ok(marketingZones(AK).includes("America/Anchorage"));
  // 17:00 UTC in December is noon Eastern but 7 AM in Hawaii.
  const noonEastern = new Date("2026-12-08T17:00:00Z");
  assert.equal(quietHoursUntil(noonEastern, "marketing", "America/Chicago", TX), null);
  assert.equal(iso(quietHoursUntil(noonEastern, "marketing", "America/Chicago", HI)), "2026-12-08T18:00:00.000Z"); // 8 AM HST
  // Alaska (AKST, UTC-9): 8 AM = 17:00 UTC, so noon Eastern is fine; 16:30 UTC isn't.
  assert.equal(quietHoursUntil(noonEastern, "marketing", "America/Chicago", AK), null);
  assert.equal(iso(quietHoursUntil(new Date("2026-12-08T16:30:00Z"), "marketing", "America/Chicago", AK)), "2026-12-08T17:00:00.000Z");
  // Hawaii's window closes at 8 PM Eastern like everyone else's.
  assert.equal(iso(nextWindowOpen(new Date("2026-12-09T01:00:00Z"), marketingZones(HI))), "2026-12-09T18:00:00.000Z");
  assert.ok(windowOpen(new Date("2026-12-08T20:00:00Z"), marketingZones(HI)));
});

test("Florida and Oklahoma numbers get at most 3 automated texts in 24 hours", () => {
  const now = new Date("2026-12-08T18:00:00Z");
  const h = (n: number) => new Date(now.getTime() - n * 3600_000);
  assert.equal(capHoldUntil(now, FL, "appointments", [h(1), h(2)]), null);
  // Three in the last 24 hours: wait until the oldest of them is a day old.
  assert.equal(iso(capHoldUntil(now, FL, "appointments", [h(20), h(5), h(1)])), new Date(h(20).getTime() + 86400_000 + 1000).toISOString());
  assert.equal(iso(capHoldUntil(now, OK, "marketing", [h(23), h(22), h(21), h(1)])), new Date(h(22).getTime() + 86400_000 + 1000).toISOString());
  // Older than a day doesn't count.
  assert.equal(capHoldUntil(now, FL, "appointments", [h(30), h(26), h(1)]), null);
  // Keyword replies and opt-in confirmations are never held; other states aren't capped.
  assert.equal(capHoldUntil(now, FL, "reply", [h(3), h(2), h(1)]), null);
  assert.equal(capHoldUntil(now, FL, "optin", [h(3), h(2), h(1)]), null);
  assert.equal(capHoldUntil(now, TX, "appointments", [h(3), h(2), h(1)]), null);
  for (const area of ["239", "305", "321", "324", "352", "386", "407", "448", "561", "645", "656", "689", "727", "728", "754", "772", "786", "813", "850", "863", "904", "941", "954", "405", "539", "572", "580", "918"]) {
    assert.ok(capHoldUntil(now, `${area}5550123`, "appointments", [h(3), h(2), h(1)]), area);
  }
});

test("the offers month starts at midnight Eastern on the 1st", () => {
  assert.equal(marketingMonthStart(new Date("2026-12-08T18:00:00Z")).toISOString(), "2026-12-01T05:00:00.000Z");
  // 11 PM Eastern on Nov 30 is still November there.
  assert.equal(marketingMonthStart(new Date("2026-12-01T04:00:00Z")).toISOString(), "2026-11-01T04:00:00.000Z");
});

test("reminders: 2 days and 1 day before from 10 AM, the same day from 8 AM with an hour to go", () => {
  const tz = "America/Chicago";
  const appt = new Date("2026-12-10T20:30:00Z"); // Thu Dec 10, 2:30 PM Central
  const at = (s: string) => new Date(s);
  const due = (now: string, bookedAt: Date | null = null) => reminderDue({ now: at(now), apptAt: appt, tz, bookedAt });
  // Tue Dec 8: 9:59 AM no, 10:00 AM yes, 8 PM no.
  assert.equal(due("2026-12-08T15:59:00Z"), null);
  assert.equal(due("2026-12-08T16:00:00Z"), "appt_d2");
  assert.equal(due("2026-12-09T02:00:00Z"), null);
  // Wed Dec 9 from 10 AM.
  assert.equal(due("2026-12-09T15:00:00Z"), null);
  assert.equal(due("2026-12-09T16:30:00Z"), "appt_d1");
  // Thu Dec 10 from 8 AM, while an hour or more is left.
  assert.equal(due("2026-12-10T13:59:00Z"), null);
  assert.equal(due("2026-12-10T14:00:00Z"), "appt_d0");
  assert.equal(due("2026-12-10T19:30:00Z"), "appt_d0");
  assert.equal(due("2026-12-10T19:31:00Z"), null);
  // 3 days out, and after the appointment: nothing.
  assert.equal(due("2026-12-07T16:00:00Z"), null);
  assert.equal(due("2026-12-10T21:00:00Z"), null);
});

test("reminders skip what the booked text just said", () => {
  const tz = "America/Chicago";
  const appt = new Date("2026-12-10T20:30:00Z");
  const d2 = new Date("2026-12-08T16:00:00Z");
  const d1 = new Date("2026-12-09T16:30:00Z");
  const d0 = new Date("2026-12-10T14:00:00Z");
  const ago = (from: Date, hours: number) => new Date(from.getTime() - hours * 3600_000);
  assert.equal(reminderDue({ now: d2, apptAt: appt, tz, bookedAt: ago(d2, 23) }), null);
  assert.equal(reminderDue({ now: d2, apptAt: appt, tz, bookedAt: ago(d2, 25) }), "appt_d2");
  assert.equal(reminderDue({ now: d1, apptAt: appt, tz, bookedAt: ago(d1, 11) }), null);
  assert.equal(reminderDue({ now: d1, apptAt: appt, tz, bookedAt: ago(d1, 13) }), "appt_d1");
  // Booked that same morning: no "see you today".
  assert.equal(reminderDue({ now: d0, apptAt: appt, tz, bookedAt: ago(d0, 0.5) }), null);
  assert.equal(reminderDue({ now: d0, apptAt: appt, tz, bookedAt: ago(d0, 15) }), "appt_d0");
});

test("reminder days follow the clinic's calendar, not UTC's", () => {
  // The appointment is Dec 11, 9 AM Pacific. 7:30 PM Pacific on Dec 9 is
  // already Dec 10 in UTC, but it's still the d2 day there.
  const tz = "America/Los_Angeles";
  const appt = new Date("2026-12-11T17:00:00Z");
  assert.equal(reminderDue({ now: new Date("2026-12-09T18:30:00Z"), apptAt: appt, tz, bookedAt: null }), "appt_d2");
  assert.equal(reminderDue({ now: new Date("2026-12-10T03:30:00Z"), apptAt: appt, tz, bookedAt: null }), "appt_d2");
  assert.equal(reminderDue({ now: new Date("2026-12-10T04:30:00Z"), apptAt: appt, tz, bookedAt: null }), null); // 8:30 PM
  assert.equal(reminderDue({ now: new Date("2026-12-10T18:00:00Z"), apptAt: appt, tz, bookedAt: null }), "appt_d1");
});
