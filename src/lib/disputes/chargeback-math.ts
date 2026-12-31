/**
 * When a charge's money was charged back, and when it came back: the money
 * side of a dispute, read from its Dispute rows only (never from the charge).
 * Pure, so payouts, the clinic ledger and the reports share it and it's
 * unit-tested.
 *
 * JB, Dec 2026: a lost chargeback counts like a refund. Fortis takes the
 * money when a case arrives and gives it back when the case is reversed, so:
 *   - the money is back with us only while the charge's latest case is
 *     REVERSED; otherwise it's charged back;
 *   - it goes out on the day the first case after the last reversal arrived
 *     (its received day), so a pre-arbitration after a reversal takes it out
 *     again;
 *   - it comes back when RevOS first saw REVERSED. A case that was already
 *     REVERSED on the very first import comes back on its own received day,
 *     so an old reversed case nets to nothing.
 * CLOSED doesn't say who won, so it counts as charged back (docs/disputes.md).
 */

export type ChargebackCase = {
  caseNumber: string;
  cycle: number;
  status: string;
  amountCents: number;
  receivedOn: Date | null;
  firstSeenAt: Date;
  statusChangedAt: Date;
};

/** One change: the money went out (charged back) or came back (reversed). */
export type ChargebackStep = { at: Date; out: boolean; caseNumber: string };

/** A charge's chargeback history: how much a chargeback takes, and each change, oldest first. */
export type ChargebackTimeline = { cents: number; steps: ChargebackStep[] };

const time = (d: Date) => d.getTime();

/**
 * The timeline from a charge's cases. `firstImportAt` is when the very first
 * import ran (the earliest firstSeenAt of any case): cases seen then are
 * history, not news.
 */
export function chargebackTimeline(cases: ChargebackCase[], chargeAmountCents: number, firstImportAt: Date | null): ChargebackTimeline {
  const sorted = [...cases].sort(
    (a, b) => a.cycle - b.cycle || (a.receivedOn ? time(a.receivedOn) : time(a.firstSeenAt)) - (b.receivedOn ? time(b.receivedOn) : time(b.firstSeenAt)) || a.caseNumber.localeCompare(b.caseNumber),
  );
  // A case is for the whole sale; a smaller case amount is a partial chargeback.
  const caseCents = sorted.reduce((m, c) => Math.max(m, c.amountCents), 0);
  const cents = Math.max(0, Math.min(chargeAmountCents, caseCents || chargeAmountCents));
  const steps: ChargebackStep[] = [];
  let out = false;
  let last = 0;
  const push = (at: Date, isOut: boolean, caseNumber: string) => {
    // Never before the previous change: a reversal RevOS saw late still follows its case.
    const t = Math.max(time(at), last);
    last = t;
    steps.push({ at: new Date(t), out: isOut, caseNumber });
    out = isOut;
  };
  for (const c of sorted) {
    const arrived = c.receivedOn ?? c.firstSeenAt;
    if (!out) push(arrived, true, c.caseNumber);
    if (c.status === "REVERSED") {
      const reversedWhenFirstSeen = time(c.statusChangedAt) === time(c.firstSeenAt);
      const historic = !!firstImportAt && time(c.firstSeenAt) === time(firstImportAt);
      // Seen reversed on the first import: it came back the day it arrived (nets to nothing).
      // Seen reversed later: from when RevOS saw it (its creation, or the status change).
      push(reversedWhenFirstSeen && historic ? arrived : c.statusChangedAt, false, c.caseNumber);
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

/** Short, stable text hash (FNV-1a), for line keys that name a chargeback state. */
export function stateHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * The line key for a charge's chargeback state as of `at`: the changes so
 * far plus the cents refunded then. The same history always gives the same
 * key (so a state is paid once), and any change gives a new one.
 */
export function chargebackStateKey(chargeId: string, t: ChargebackTimeline, at: Date, refundedCents: number): string {
  const seen = t.steps.filter((s) => time(s.at) < time(at));
  const text = `${t.cents}|${refundedCents}|${seen.map((s) => `${s.caseNumber}:${s.out ? "o" : "b"}:${time(s.at)}`).join(",")}`;
  return `chargeback:${chargeId}:${seen.length}:${stateHash(text)}`;
}

/** The case a line is about at `at`: the last change before it. */
export function chargebackCaseAt(t: ChargebackTimeline | undefined, at: Date): ChargebackStep | null {
  if (!t) return null;
  let found: ChargebackStep | null = null;
  for (const s of t.steps) {
    if (time(s.at) > time(at)) break;
    found = s;
  }
  return found;
}
