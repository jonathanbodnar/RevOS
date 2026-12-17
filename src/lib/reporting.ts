/**
 * Reporting math for the super-admin reporting center.
 *
 * Money model (all integers, in cents):
 *  - Every transaction has the customer-facing processing fee (3.9% + $0.39)
 *    baked into its stored amount. `reverseFee` recovers the base price and the
 *    fee portion RevOS collected.
 *  - Processing cost: RevOS books a SECOND 3.9% + $0.39 on the gross as a cost
 *    (`processingCostCents`, the same model as the patient fee).
 *  - Down payments: the post-fee base is split between RevOS and the clinic per
 *    the clinic's down-payment share % (default 50/50).
 *  - Recurring: RevOS takes the clinic's flat per-cycle recurring share field
 *    (e.g. $75 of a $250 subscription); the clinic keeps the remainder.
 *  - Each down payment with an assigned implementor pays a flat commission,
 *    taken out of what's due to the clinic (JB, Dec 15 2026): a $1,500 sale is
 *    $750 / $750, and the clinic is due $750 − $140 = $610. The base always
 *    splits into clinic due + RevOS share + commission, so the commission
 *    doesn't reduce RevOS NET. Payout lines: src/lib/payouts/rules.ts.
 *  - Advanced costs (supplements, booklets) are subtracted from RevOS net.
 *
 * NOTE: recurring charges ARE stored as individual Charge rows (written by
 * RevOS's billing run, src/lib/billing.ts, and before Dec 2026 by the old
 * processor's webhook). Reports therefore count actual recurring charges
 * collected in the period rather than projecting from active subscriptions.
 */

import { FEE_PERCENT, FEE_FLAT_CENTS, calcFee } from "./fees";
import { addDays, dayInTz, zonedTimeToUtc } from "./call-center/time";

export type PeriodPreset = "mtd" | "last_month" | "ytd" | "range" | "all";

export type ResolvedPeriod = {
  preset: PeriodPreset;
  start: Date | null;
  end: Date | null;
  label: string;
};

/**
 * Report periods are Central calendar days and months (RevOS bills at 8 PM
 * Central, and payout runs and clinic earnings use Central days), whatever
 * the server's time zone: a renewal at 8 PM Central on the 31st is in that
 * month, not the next.
 */
export const REPORT_TZ = "America/Chicago";

/** The first instant of a Central day (YYYY-MM-DD). */
function centralStart(day: string): Date {
  return zonedTimeToUtc(`${day}T00:00`, REPORT_TZ) as Date;
}
/** The last millisecond of a Central day. */
function centralEnd(day: string): Date {
  return new Date(centralStart(addDays(day, 1)).getTime() - 1);
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** A real YYYY-MM-DD day between 2000 and 2100 (a crafted range can't break the time-zone math). */
const isDayString = (v: string | null | undefined): v is string => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const year = Number(v.slice(0, 4));
  const d = new Date(`${v}T00:00:00Z`);
  return year >= 2000 && year <= 2100 && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

export function resolvePeriod(
  preset: PeriodPreset,
  fromStr?: string | null,
  toStr?: string | null,
  now: Date = new Date(),
): ResolvedPeriod {
  const today = dayInTz(now, REPORT_TZ);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const pad = (n: number) => String(n).padStart(2, "0");
  switch (preset) {
    case "mtd": {
      const start = centralStart(`${y}-${pad(m)}-01`);
      return { preset, start, end: now, label: `Month to date · ${MONTHS[m - 1]} ${y}` };
    }
    case "last_month": {
      const py = m === 1 ? y - 1 : y;
      const pm = m === 1 ? 12 : m - 1;
      const start = centralStart(`${py}-${pad(pm)}-01`);
      const end = new Date(centralStart(`${y}-${pad(m)}-01`).getTime() - 1);
      return { preset, start, end, label: `${MONTHS[pm - 1]} ${py}` };
    }
    case "ytd": {
      const start = centralStart(`${y}-01-01`);
      return { preset, start, end: now, label: `Year to date · ${y}` };
    }
    case "range": {
      const start = isDayString(fromStr) ? centralStart(fromStr) : null;
      const end = isDayString(toStr) ? centralEnd(toStr) : null;
      const fmt = (d: string | null | undefined) => (isDayString(d) ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC" }) : "…");
      return { preset, start, end, label: `${fmt(fromStr)} – ${fmt(toStr)}` };
    }
    default:
      return { preset: "all", start: null, end: null, label: "All time" };
  }
}

/** Recover the base price and processing-fee portion from a fee-included total. */
export function reverseFee(totalCents: number): { baseCents: number; feeCents: number } {
  if (totalCents <= FEE_FLAT_CENTS) {
    return { baseCents: 0, feeCents: totalCents };
  }
  let base = Math.round((totalCents - FEE_FLAT_CENTS) / (1 + FEE_PERCENT));
  if (base < 0) base = 0;
  // Correct any rounding drift so reverseFee(calcFee(x).total) === x.
  for (const cand of [base, base - 1, base + 1, base - 2, base + 2]) {
    if (cand < 0) continue;
    if (calcFee(cand).totalCents === totalCents) {
      base = cand;
      break;
    }
  }
  return { baseCents: base, feeCents: totalCents - base };
}

/**
 * The processing cost RevOS books on a gross transaction: 3.9% + $0.39, the
 * same model as the fee patients pay (src/lib/fees.ts). Named
 * `lunarpayCostCents` until Dec 2026, when it was LunarPay's fee to RevOS;
 * the math is unchanged so past and new reports compare. Not called
 * `processingFeeCents`: that's the fee RevOS collects (revenue) on the
 * economics below.
 */
export function processingCostCents(grossCents: number): number {
  if (grossCents <= 0) return 0;
  return Math.round(grossCents * FEE_PERCENT) + FEE_FLAT_CENTS;
}

/** Amount that actually remains collected after full or partial refunds. */
export function netChargeAmountCents(
  amountCents: number,
  refundedCents: number,
): number {
  return Math.max(0, amountCents - Math.max(0, refundedCents));
}

export type ClinicShareConfig = {
  revosDownPaymentSharePct: number;
  implementorFeeCents: number;
  revosRecurringShareCents: number;
};

export type DownPaymentEconomics = {
  grossCents: number; // fee-included amount charged
  baseCents: number; // down payment price (fee removed)
  processingFeeCents: number; // fee RevOS collected (revenue)
  processingCostCents: number; // processing cost RevOS books (cost)
  revosShareCents: number; // RevOS cut of the base
  clinicShareCents: number; // clinic cut of the base
  implementorCommissionCents: number; // paid to implementor from the clinic's cut, 0 if none
  clinicDueCents: number; // clinic cut − commission: what RevOS owes the clinic
  revosProfitCents: number;
  clinicProfitCents: number;
};

export function downPaymentEconomics(
  grossCents: number,
  cfg: ClinicShareConfig,
  implementorCommissionCents: number | null,
): DownPaymentEconomics {
  const { baseCents, feeCents } = reverseFee(grossCents);
  const procCost = processingCostCents(grossCents);
  const pct = Math.min(100, Math.max(0, cfg.revosDownPaymentSharePct));
  const revosShare = Math.round((baseCents * pct) / 100);
  const clinicShare = baseCents - revosShare;
  const commission = implementorCommissionCents ?? 0;
  return {
    grossCents,
    baseCents,
    processingFeeCents: feeCents,
    processingCostCents: procCost,
    revosShareCents: revosShare,
    clinicShareCents: clinicShare,
    implementorCommissionCents: commission,
    clinicDueCents: clinicShare - commission,
    // The split is a clean 50/50 of the post-fee base; the commission comes
    // out of the clinic's half, so base = clinic due + RevOS share + commission.
    revosProfitCents: revosShare,
    clinicProfitCents: clinicShare - commission,
  };
}

export type RecurringEconomics = {
  grossCents: number;
  baseCents: number;
  processingFeeCents: number;
  processingCostCents: number;
  revosShareCents: number;
  clinicShareCents: number;
  revosProfitCents: number;
  clinicProfitCents: number;
};

export function recurringEconomics(
  grossCents: number,
  cfg: ClinicShareConfig,
): RecurringEconomics {
  const { baseCents, feeCents } = reverseFee(grossCents);
  const procCost = processingCostCents(grossCents);
  // Recurring uses the clinic's flat per-cycle recurring share field (e.g.
  // $75 of a $250 subscription) — NOT the down-payment % split.
  const revosShare = Math.min(baseCents, cfg.revosRecurringShareCents);
  const clinicShare = baseCents - revosShare;
  return {
    grossCents,
    baseCents,
    processingFeeCents: feeCents,
    processingCostCents: procCost,
    revosShareCents: revosShare,
    clinicShareCents: clinicShare,
    revosProfitCents: revosShare,
    clinicProfitCents: clinicShare,
  };
}

export type CareCreditEconomics = {
  amountCents: number;
  revosShareCents: number;
  clinicShareCents: number;
};

/**
 * Care Credit is collected by the clinic via external financing — no card is
 * run, so there is NO processing fee. It's split on the raw amount using the
 * clinic's down-payment share %. Because the clinic already holds the cash,
 * RevOS's share is something the clinic OWES RevOS (handled in the balance).
 */
export function careCreditEconomics(
  amountCents: number,
  cfg: ClinicShareConfig,
): CareCreditEconomics {
  const pct = Math.min(100, Math.max(0, cfg.revosDownPaymentSharePct));
  const revosShare = Math.round((amountCents * pct) / 100);
  return {
    amountCents,
    revosShareCents: revosShare,
    clinicShareCents: amountCents - revosShare,
  };
}

/** Monthly-equivalent multiplier for normalizing recurring revenue. */
export function monthlyFactor(frequency: string): number {
  switch (frequency) {
    case "weekly":
      return 52 / 12;
    case "quarterly":
      return 1 / 3;
    case "yearly":
      return 1 / 12;
    default:
      return 1; // monthly
  }
}
