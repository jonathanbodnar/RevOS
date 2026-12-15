/**
 * Cancel request vocabulary: reasons (the revenue workbook's Cancelled tab),
 * how a request arrived, where it stands, and the refund decision.
 * Isomorphic: no server imports, safe in client components.
 */

export const CANCEL_REASONS = ["push", "seven_day_clause", "cancellation", "never_paid", "other"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
export const CANCEL_REASON_LABEL: Record<CancelReason, string> = {
  push: "Push (no card)",
  seven_day_clause: "7-day clause",
  cancellation: "Cancellation",
  never_paid: "Never paid",
  other: "Other",
};

export const CANCEL_CHANNELS = ["text", "email", "phone", "clinic"] as const;
export type CancelChannel = (typeof CANCEL_CHANNELS)[number];
export const CANCEL_CHANNEL_LABEL: Record<CancelChannel, string> = {
  text: "Text",
  email: "Email",
  phone: "Phone",
  clinic: "Clinic",
};

/** "deciding": someone has claimed it and is stopping billing right now. */
export const REQUEST_STATUSES = ["open", "save_attempt", "deciding", "decided", "closed"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const REQUEST_STATUS_LABEL: Record<RequestStatus, string> = {
  open: "Open",
  save_attempt: "Save attempt",
  deciding: "Being decided",
  decided: "Refund to issue",
  closed: "Closed",
};
/** Still waiting for a decision (including one being made right now). */
export const UNDECIDED: readonly RequestStatus[] = ["open", "save_attempt", "deciding"];

export const OUTCOMES = ["cancelled", "kept"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const REFUND_DECISIONS = ["none", "partial", "full"] as const;
export type RefundDecision = (typeof REFUND_DECISIONS)[number];
export const REFUND_LABEL: Record<RefundDecision, string> = {
  none: "No refund",
  partial: "Partial refund",
  full: "Full refund",
};

/** Churn report columns: request reasons plus plans billing ended after declines. */
export const CHURN_REASONS = [...CANCEL_REASONS, "failed_card", "no_request"] as const;
export type ChurnReason = (typeof CHURN_REASONS)[number];
export const CHURN_REASON_LABEL: Record<ChurnReason, string> = {
  ...CANCEL_REASON_LABEL,
  failed_card: "Failed card",
  no_request: "Cancelled, no request",
};

export const isCancelReason = (v: unknown): v is CancelReason =>
  typeof v === "string" && (CANCEL_REASONS as readonly string[]).includes(v);
export const isCancelChannel = (v: unknown): v is CancelChannel =>
  typeof v === "string" && (CANCEL_CHANNELS as readonly string[]).includes(v);
export const isRequestStatus = (v: unknown): v is RequestStatus =>
  typeof v === "string" && (REQUEST_STATUSES as readonly string[]).includes(v);

export const reasonLabel = (v: string | null | undefined) => (isCancelReason(v) ? CANCEL_REASON_LABEL[v] : v || "—");
export const channelLabel = (v: string | null | undefined) => (isCancelChannel(v) ? CANCEL_CHANNEL_LABEL[v] : v || "—");
export const refundLabel = (v: string | null | undefined) =>
  v && (REFUND_DECISIONS as readonly string[]).includes(v) ? REFUND_LABEL[v as RefundDecision] : "Not decided";

/** Dates on these screens read in Central time (Premiere Wellness's day), the same on server and browser. */
export const DISPLAY_TZ = "America/Chicago";
export const shortDay = (d: Date) =>
  d.toLocaleDateString("en-US", { timeZone: DISPLAY_TZ, month: "short", day: "numeric", year: "numeric" });
/** A stored day (00:00 UTC, e.g. a written-notice date) as written: no time zone shift. */
export const storedDay = (d: Date) =>
  d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

/** Where a patient's latest cancel request stands, in words a clinic can pass on. */
export function requestOutcomeText(r: {
  status: string;
  outcome: string | null;
  receivedAt: Date;
  decidedAt: Date | null;
  refundDecision: string | null;
  refundCents: number | null;
}): string {
  const when = shortDay(r.decidedAt ?? r.receivedAt);
  if (r.outcome === "kept") return `Kept: they're staying on their plan (${when}).`;
  if (r.outcome === "cancelled") {
    const refund =
      r.refundDecision === "partial" && r.refundCents
        ? `Partial refund (${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(r.refundCents / 100)})`
        : r.refundDecision
          ? refundLabel(r.refundDecision)
          : "Refund not decided yet";
    const pending = r.status === "decided" && r.refundDecision && r.refundDecision !== "none" ? ", being issued" : "";
    return `Cancelled on ${when} by Premiere Wellness. ${refund}${pending}.`;
  }
  return `Forwarded on ${shortDay(r.receivedAt)}. Premiere Wellness is handling it; the outcome shows here.`;
}

/** "2026-12-03" → that day at 00:00 UTC (how dates without a time are stored); null if it isn't one. */
export function dayToDate(s: string | null | undefined): Date | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

/** Plan references stored on a request: "subscription:<id>" / "schedule:<id>". */
export type PlanRef = { kind: "subscription" | "schedule"; id: string };
export const planRef = (p: PlanRef) => `${p.kind}:${p.id}`;
export function parsePlanRef(s: string): PlanRef | null {
  const m = /^(subscription|schedule):(.+)$/.exec(s);
  return m ? { kind: m[1] as PlanRef["kind"], id: m[2] } : null;
}
