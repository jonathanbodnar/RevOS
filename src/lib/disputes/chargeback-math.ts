/**
 * When a charge's money was charged back, and when it came back: the money
 * side of a dispute, read from its Dispute rows and their status history
 * (the `dispute.received` / `dispute.status_changed` audit rows), never from
 * the charge. Pure, so payouts, the clinic ledger and the reports share it
 * and it's unit-tested.
 *
 * JB, Dec 2026: a lost chargeback counts like a refund. Fortis takes the
 * money when a case arrives and gives it back when the case is reversed:
 *   - the money goes out on the day a case arrived (its received day);
 *   - it comes back when RevOS first saw that case REVERSED. REVERSED then
 *     CLOSED stays back (the case closed in our favour); REVERSED then OPEN
 *     goes out again;
 *   - a later case on the same sale (a second chargeback, a pre-arbitration)
 *     takes it out again from its received day, and only the latest case's
 *     status moves the money;
 *   - a case already REVERSED when RevOS first saw it (on the first import
 *     or later) came back the day it arrived, so it books nothing.
 * CLOSED alone doesn't say who won, so a case that was never reversed stays
 * charged back (docs/disputes.md).
 *
 * Fortis's days (received, sale) are calendar days: the UTC date it names,
 * taken as that day in Central, where payout periods are.
 */
import { zonedTimeToUtc } from "../call-center/time";

/** rules.ts PAYOUT_TZ (not imported: rules.ts imports this file). */
const PAYOUT_TZ = "America/Chicago";

/** A status a case had from `at` on. */
export type CaseStatus = { at: Date; status: string };

export type ChargebackCase = {
  caseNumber: string;
  cycle: number;
  amountCents: number;
  receivedOn: Date | null;
  firstSeenAt: Date;
  /** Kept by the first import (Dispute.firstImport): history, not news. */
  firstImport: boolean;
  /** Its status when RevOS first saw it, then each change; oldest first. */
  statuses: CaseStatus[];
};

/** One change: the money went out (charged back) or came back. `key` is stable: `<case>:out:<n>` / `<case>:back:<n>`. */
export type ChargebackStep = { at: Date; out: boolean; caseNumber: string; key: string };

/** A charge's chargeback history: how much a chargeback takes, and each change, oldest first. */
export type ChargebackTimeline = { cents: number; steps: ChargebackStep[] };

const time = (d: Date) => d.getTime();

/** A Fortis calendar day (stored as UTC midnight) as the instant that day starts in Central. */
export function fortisDayStart(d: Date): Date {
  return zonedTimeToUtc(`${d.toISOString().slice(0, 10)}T00:00`, PAYOUT_TZ) as Date;
}

type Ev = { at: number; order: number; seq: number; c: ChargebackCase; status?: string };

/** The timeline from a charge's cases and their status history. */
export function chargebackTimeline(cases: ChargebackCase[], chargeAmountCents: number): ChargebackTimeline {
  // A case is for the whole sale; a smaller case amount is a partial chargeback.
  const caseCents = cases.reduce((m, c) => Math.max(m, c.amountCents), 0);
  const cents = Math.max(0, Math.min(chargeAmountCents, caseCents || chargeAmountCents));
  const events: Ev[] = [];
  for (const c of cases) {
    const arrived = c.receivedOn ? time(fortisDayStart(c.receivedOn)) : time(c.firstSeenAt);
    events.push({ at: arrived, order: 0, seq: 0, c });
    const statuses = [...c.statuses].sort((a, b) => time(a.at) - time(b.at));
    statuses.forEach((s, i) => {
      // The status a case had when RevOS first saw it counts from the day it
      // arrived: one already REVERSED then (by the first import or later)
      // books nothing, never an out and a back.
      const at = i === 0 ? arrived : Math.max(time(s.at), arrived);
      events.push({ at, order: 1, seq: i + 1, c, status: s.status.toUpperCase() });
    });
  }
  events.sort((a, b) => a.at - b.at || a.order - b.order || a.c.cycle - b.c.cycle || a.c.caseNumber.localeCompare(b.c.caseNumber) || a.seq - b.seq);

  const steps: ChargebackStep[] = [];
  const counts = new Map<string, { out: number; back: number }>();
  const last = new Map<string, string>();
  let latest: ChargebackCase | null = null;
  let out = false;
  const push = (at: number, isOut: boolean, c: ChargebackCase) => {
    const n = counts.get(c.caseNumber) ?? { out: 0, back: 0 };
    const k = isOut ? ++n.out : ++n.back;
    counts.set(c.caseNumber, n);
    steps.push({ at: new Date(at), out: isOut, caseNumber: c.caseNumber, key: `${c.caseNumber}:${isOut ? "out" : "back"}:${k}` });
    out = isOut;
  };
  for (const e of events) {
    if (e.order === 0) {
      if (!latest || e.c.cycle >= latest.cycle) latest = e.c;
      if (!out) push(e.at, true, e.c);
      continue;
    }
    const prev = last.get(e.c.caseNumber);
    last.set(e.c.caseNumber, e.status!);
    // Only the latest case's status moves the money.
    if (latest !== e.c) continue;
    if (e.status === "REVERSED") {
      if (out) push(e.at, false, e.c);
    } else if (prev === "REVERSED" && e.status !== "CLOSED" && !out) {
      // Reopened after a reversal: the bank took it again.
      push(e.at, true, e.c);
    }
  }
  return { cents, steps };
}

/** Cents charged back as of `at` (changes before it count). */
export function chargedBackBefore(t: ChargebackTimeline | undefined, at: Date): number {
  if (!t) return 0;
  let out = false;
  for (const s of t.steps) {
    if (time(s.at) >= time(at)) break;
    out = s.out;
  }
  return out ? t.cents : 0;
}

/** The money a charge no longer has: a refund and a chargeback on it never add up (the larger counts). */
export const effectiveRefunded = (refundedCents: number, chargedBackCents: number) => Math.max(refundedCents, chargedBackCents);

/** The change a line is about: the step with this key's case, or the last change before `at`. */
export function chargebackStepFor(t: ChargebackTimeline | undefined, lineKey: string, at: Date): ChargebackStep | null {
  if (!t) return null;
  const own = t.steps.find((s) => lineKey === `chargeback:${s.key}`);
  if (own) return own;
  let found: ChargebackStep | null = null;
  for (const s of t.steps) {
    if (time(s.at) > time(at)) break;
    found = s;
  }
  return found;
}
