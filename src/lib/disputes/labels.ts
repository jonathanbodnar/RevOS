/**
 * Words for disputes (chargebacks), shared by Admin → Disputes, the patient's
 * page and the Slack alerts. Isomorphic: no database, no Fortis.
 */

/** Fortis's statuses: OPEN (waiting on us or the bank), CLOSED, REVERSED. */
const STATUS_LABEL: Record<string, string> = {
  OPEN: "Open",
  // Fortis doesn't say who won a closed case; the deposits do.
  CLOSED: "Closed",
  REVERSED: "Reversed (money back to us)",
};

export function disputeStatusLabel(status: string): string {
  return STATUS_LABEL[status.toUpperCase()] ?? status;
}

export const isOpenDispute = (d: { status: string }) => d.status.toUpperCase() === "OPEN";

const ordinal = (n: number) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
};

/**
 * Which case on the sale this is ("… case" follows it): a later one is a
 * second chargeback or a pre-arbitration.
 */
export function cycleLabel(cycle: number): string {
  if (cycle <= 1) return "1st";
  if (cycle === 2) return "Pre-arbitration / 2nd";
  return ordinal(cycle);
}

/**
 * The charge was refunded in RevOS and the chargeback wasn't reversed: the
 * patient may have had the money back twice (the refund and the bank's).
 */
export function refundedAndChargedBack(d: { status: string; charge: { refundedCents: number } | null }): boolean {
  return !!d.charge && d.charge.refundedCents > 0 && d.status.toUpperCase() !== "REVERSED";
}

/** A UTC-midnight day from Fortis as "Dec 17, 2026" (no time zone shift). */
export function disputeDay(d: Date | null): string {
  if (!d) return "—";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
