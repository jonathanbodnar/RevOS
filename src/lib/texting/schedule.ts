/**
 * When a text may go out: consent, quiet hours, the Florida/Oklahoma cap, the
 * monthly offers cap, and when appointment reminders are due. Pure, so it is
 * unit-tested without a database; the queue (send.ts) feeds it the rows.
 */
import { dayInTz, diffDays, minutesInTz, zonedTimeToUtc, addDays } from "../call-center/time";
import type { OutKind, Purpose, ReminderKind } from "./messages";

/** Texts go out 8 AM to 8 PM in the recipient's time. */
export const SEND_START_MINUTE = 8 * 60;
export const SEND_END_MINUTE = 20 * 60;

/** Offers: 8 AM to 8 PM in every continental zone (11 AM to 8 PM Eastern). */
export const CONTINENTAL_ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles"];
const AREA_CODE_ZONES: Record<string, string> = { "808": "Pacific/Honolulu", "907": "America/Anchorage" };

/**
 * Florida and Oklahoma (mini-TCPA): at most 3 automated texts to a person in
 * any 24 hours. Keyed on the area code, the only location we have.
 */
export const FL_AREA_CODES = ["239", "305", "321", "324", "352", "386", "407", "448", "561", "645", "656", "689", "727", "728", "754", "772", "786", "813", "850", "863", "904", "941", "954"];
export const OK_AREA_CODES = ["405", "539", "572", "580", "918"];
const CAPPED_AREA_CODES = new Set([...FL_AREA_CODES, ...OK_AREA_CODES]);
export const CAP_PER_24H = 3;
/** Purposes held by the cap; keyword replies and opt-in confirmations never are. */
const CAPPED_PURPOSES = new Set<Purpose>(["appointments", "marketing", "billing"]);
/** Purposes that count toward it (sent texts only). */
export const CAP_COUNTED_PURPOSES: Purpose[] = ["appointments", "marketing", "optin", "billing"];

/** The web disclosure promises "Up to 4 msgs/month". */
export const MARKETING_MONTHLY_CAP = 4;
/** Calendar months for the offers cap are Eastern. */
export const MARKETING_MONTH_TZ = "America/New_York";

export function inCappedState(phone: string): boolean {
  return CAPPED_AREA_CODES.has(phone.slice(0, 3));
}

export function marketingZones(phone: string): string[] {
  const extra = AREA_CODE_ZONES[phone.slice(0, 3)];
  return extra ? [...CONTINENTAL_ZONES, extra] : CONTINENTAL_ZONES;
}

/** Is it 8 AM to 8 PM in every one of these zones? */
export function windowOpen(at: Date, zones: string[]): boolean {
  return zones.every((z) => {
    const m = minutesInTz(at, z);
    return m >= SEND_START_MINUTE && m < SEND_END_MINUTE;
  });
}

/**
 * The first moment at or after `now` when every zone is inside the window.
 * The window can only open at some zone's 8 AM, so those are the candidates
 * (computed per zone, which keeps DST changes exact).
 */
export function nextWindowOpen(now: Date, zones: string[]): Date {
  if (windowOpen(now, zones)) return now;
  const candidates: Date[] = [];
  for (const z of zones) {
    const today = dayInTz(now, z);
    for (let d = 0; d <= 2; d++) {
      const t = zonedTimeToUtc(`${addDays(today, d)}T08:00`, z);
      if (t && t > now) candidates.push(t);
    }
  }
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates.find((t) => windowOpen(t, zones)) ?? new Date(now.getTime() + 86400_000);
}

/**
 * Quiet hours: null = send now, else hold until this time. Appointment texts
 * follow the clinic's time zone; offers must fit every zone the person might
 * be in. Replies, opt-in confirmations and tests go any time.
 */
export function quietHoursUntil(now: Date, purpose: Purpose, clinicTz: string, phone: string): Date | null {
  // Account texts keep the appointment hours (the clinic's 8 AM to 8 PM).
  if (purpose === "appointments" || purpose === "billing") {
    const next = nextWindowOpen(now, [clinicTz]);
    return next.getTime() === now.getTime() ? null : next;
  }
  if (purpose === "marketing") {
    const next = nextWindowOpen(now, marketingZones(phone));
    return next.getTime() === now.getTime() ? null : next;
  }
  return null;
}

/**
 * Florida/Oklahoma: with 3 automated texts already sent in the last 24 hours,
 * hold until the oldest of those three is 24 hours old. `sentTimes` = sent
 * texts that count (CAP_COUNTED_PURPOSES) in the last 24 hours.
 */
export function capHoldUntil(now: Date, phone: string, purpose: Purpose, sentTimes: Date[]): Date | null {
  if (!CAPPED_PURPOSES.has(purpose) || !inCappedState(phone)) return null;
  const recent = sentTimes
    .filter((t) => t.getTime() > now.getTime() - 86400_000 && t.getTime() <= now.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  if (recent.length < CAP_PER_24H) return null;
  return new Date(recent[recent.length - CAP_PER_24H].getTime() + 86400_000 + 1000);
}

/** The start of this calendar month (Eastern), for the offers cap. */
export function marketingMonthStart(now: Date): Date {
  const day = dayInTz(now, MARKETING_MONTH_TZ);
  return zonedTimeToUtc(`${day.slice(0, 8)}01T00:00`, MARKETING_MONTH_TZ)!;
}

export type ConsentRow = { appointments: boolean; marketing: boolean; billing?: boolean; optedOutAt: Date | null } | null;

export type SkipReason =
  | "texting_off"
  | "account_texts_off"
  | "no_from_number"
  | "no_consent"
  | "opted_out"
  | "marketing_off"
  | "monthly_cap"
  | "appointment_passed"
  | "appointment_changed"
  | "too_late"
  | "invalid_phone"
  | "status_changed";

export const SKIP_LABEL: Record<SkipReason, string> = {
  texting_off: "Texting is off",
  account_texts_off: "Account texts are off",
  no_from_number: "No texting number set",
  no_consent: "No consent for this kind of text",
  opted_out: "Replied STOP",
  marketing_off: "Offers are off",
  monthly_cap: "Already had 4 offers this month",
  appointment_passed: "The appointment has passed",
  appointment_changed: "The appointment changed",
  too_late: "Too late to send that day",
  invalid_phone: "Not a US mobile number",
  status_changed: "Their status changed before it went",
};

/**
 * Consent for this text, or why not. Appointment texts need appointment
 * consent; account texts (billing) need account-text consent; offers need
 * marketing consent and offers switched on; replies,
 * opt-in confirmations and tests only need the person not to have replied
 * STOP. The STOP confirmation itself, and HELP (carriers expect HELP to be
 * answered whatever the opt-in state), always go.
 */
export function consentBlock(purpose: Purpose, kind: OutKind, consent: ConsentRow, marketingEnabled: boolean): SkipReason | null {
  if (kind === "stop" || kind === "help") return null;
  if (purpose === "appointments") {
    if (consent?.optedOutAt) return "opted_out";
    return consent?.appointments ? null : "no_consent";
  }
  if (purpose === "billing") {
    if (consent?.optedOutAt) return "opted_out";
    return consent?.billing ? null : "no_consent";
  }
  if (purpose === "marketing") {
    if (!marketingEnabled) return "marketing_off";
    if (consent?.optedOutAt) return "opted_out";
    return consent?.marketing ? null : "no_consent";
  }
  return consent?.optedOutAt ? "opted_out" : null;
}

/** When a clinic's reminders go (each clinic can change it: src/lib/flows/settings.ts). */
export type ReminderTiming = {
  /** The first reminder goes this many days before (2 to 7). */
  daysBefore: number;
  /** The earlier reminders go from this minute of the clinic's day. */
  minute: number;
  /** The same-day reminder goes from this minute. */
  dayOfMinute: number;
};
export const DEFAULT_REMINDER_TIMING: ReminderTiming = { daysBefore: 2, minute: 10 * 60, dayOfMinute: SEND_START_MINUTE };

/**
 * Which appointment reminder (if any) is due for a booked lead right now
 * (the default timing; a clinic's `timing` changes the days and times):
 *   - appt_d2 on the clinic-local day two days before, from 10 AM, unless
 *     they booked in the last 24 hours;
 *   - appt_d1 the day before, from 10 AM, unless booked in the last 12 hours;
 *   - appt_d0 the same day, from 8 AM, only with an hour or more to go, and
 *     not when they booked earlier that day (the booked text just said it).
 * None after 8 PM (it would wait overnight and read wrong the next day).
 * `bookedAt` = when the current appointment time was set, if known.
 */
export function reminderDue(input: { now: Date; apptAt: Date; tz: string; bookedAt: Date | null; timing?: ReminderTiming }): ReminderKind | null {
  const { now, apptAt, tz, bookedAt } = input;
  const timing = input.timing ?? DEFAULT_REMINDER_TIMING;
  if (apptAt <= now) return null;
  const today = dayInTz(now, tz);
  const diff = diffDays(today, dayInTz(apptAt, tz));
  const m = minutesInTz(now, tz);
  if (m >= SEND_END_MINUTE) return null;
  const sinceBooked = bookedAt ? now.getTime() - bookedAt.getTime() : Infinity;
  if (diff === Math.max(2, timing.daysBefore)) return m >= timing.minute && sinceBooked >= 24 * 3600_000 ? "appt_d2" : null;
  if (diff === 1) return m >= timing.minute && sinceBooked >= 12 * 3600_000 ? "appt_d1" : null;
  if (diff === 0) {
    if (m < Math.max(SEND_START_MINUTE, timing.dayOfMinute) || apptAt.getTime() - now.getTime() < 60 * 60_000) return null;
    if (bookedAt && dayInTz(bookedAt, tz) === today) return null;
    return "appt_d0";
  }
  return null;
}
