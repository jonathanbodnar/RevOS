/**
 * Reading disputes (chargebacks) for Admin → Disputes, the patient's page and
 * the flows. The rows come from Fortis (./fortis-sync.ts).
 */
import { prisma } from "../prisma";
import { decryptField } from "../encryption";
import { patientHolds, type PatientHolds } from "./billing-hold";

/** Whether a patient, or one card, has a dispute still open with the bank. */
export async function hasOpenDispute(by: { customerId: string } | { paymentMethodId: string }): Promise<boolean> {
  const where = "customerId" in by ? { customerId: by.customerId } : { charge: { paymentMethodId: by.paymentMethodId } };
  return (await prisma.dispute.count({ where: { ...where, status: "OPEN" } })) > 0;
}

/** Customers (of these) with any dispute, open or not. */
export async function customersWithDisputes(customerIds: string[]): Promise<Set<string>> {
  if (!customerIds.length) return new Set();
  const rows = await prisma.dispute.findMany({ where: { customerId: { in: customerIds } }, select: { customerId: true }, distinct: ["customerId"] });
  return new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x));
}

export type PatientDispute = {
  id: string;
  chargeId: string | null;
  amountCents: number;
  reason: string | null;
  status: string;
  cycle: number;
  transactionOn: Date | null;
  receivedOn: Date | null;
};

/** A patient's disputes for their page's banner, open first, then newest. */
export async function patientDisputes(customerId: string): Promise<PatientDispute[]> {
  try {
    const rows = await prisma.dispute.findMany({
      where: { customerId },
      orderBy: [{ receivedOn: "desc" }, { caseNumber: "desc" }],
      select: { id: true, chargeId: true, amountCents: true, reason: true, status: true, cycle: true, transactionOn: true, receivedOn: true },
    });
    return [...rows.filter((r) => r.status === "OPEN"), ...rows.filter((r) => r.status !== "OPEN")];
  } catch (e) {
    // The patient page (front desk taking payments included) never fails over the banner.
    console.error("patientDisputes failed", e instanceof Error ? e.message : e);
    return [];
  }
}

export const DISPUTE_FILTERS = ["all", "open", "unhandled"] as const;
export type DisputeFilter = (typeof DISPUTE_FILTERS)[number];

export type DisputeRow = {
  id: string;
  caseNumber: string;
  status: string;
  reason: string | null;
  cycle: number;
  amountCents: number;
  last4: string | null;
  cardBrand: string | null;
  transactionOn: string | null;
  receivedOn: string | null;
  matchedBy: string;
  clinic: { id: string; name: string } | null;
  customer: {
    id: string;
    clinicId: string | null;
    name: string;
    /** First name and last initial, for the billing department. */
    shortName: string;
    isActive: boolean;
  } | null;
  implementor: string | null;
  charge: { id: string; createdAt: string; amountCents: number; refundedCents: number; status: string } | null;
  /** The patient's plans now: whether RevOS is still billing them (`active` leaves out plans on hold). */
  plan: { active: number; held: number; nextPaymentOn: string | null; lastEndedAt: string | null };
  /** What the case did to billing (billing-hold.ts), and the patient's held plans and cards for Resume / Unblock. */
  billingAction: string | null;
  holds: PatientHolds | null;
  /** Super admins only (null for billing, who get no clinical or PHI detail). */
  lastInBodyOn: string | null;
  cancelRequests: number | null;
  notesCount: number | null;
  handled: { at: string; by: string | null; note: string | null } | null;
};

/**
 * Every dispute for Admin → Disputes: open first, then newest received (500
 * of each at most). `clinical` (super admins) adds the last InBody scan and
 * the notes and cancel-request counts.
 */
export async function disputeRows(filter: DisputeFilter, opts: { clinical?: boolean } = {}): Promise<DisputeRow[]> {
  const where = filter === "open" ? { status: "OPEN" } : filter === "unhandled" ? { handledAt: null } : {};
  const include = {
    clinic: { select: { id: true, name: true } },
    customer: { select: { id: true, clinicId: true, firstName: true, lastName: true, isActive: true, implementor: { select: { name: true } } } },
    charge: { select: { id: true, createdAt: true, amountCents: true, refundedCents: true, status: true } },
  } as const;
  const orderBy = [{ receivedOn: "desc" as const }, { caseNumber: "desc" as const }];
  // Open ones are read on their own, so older open cases are never cut off by newer closed ones.
  const [openRows, restRows] = await Promise.all([
    prisma.dispute.findMany({ where: { ...where, status: "OPEN" }, orderBy, take: 500, include }),
    filter === "open" ? Promise.resolve([]) : prisma.dispute.findMany({ where: { ...where, NOT: { status: "OPEN" } }, orderBy, take: 500, include }),
  ]);
  const rows = [...openRows, ...restRows];
  const customerIds = [...new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x))];
  const handlerIds = [...new Set(rows.map((r) => r.handledById).filter((x): x is string => !!x))];
  const none = Promise.resolve([] as never[]);
  const [subs, schedules, scans, requests, notes, crmNotes, handlers] = await Promise.all([
    customerIds.length
      ? prisma.subscription.findMany({ where: { customerId: { in: customerIds } }, select: { customerId: true, status: true, nextPaymentOn: true, cancelledAt: true, heldAt: true } })
      : none,
    customerIds.length ? prisma.paymentSchedule.findMany({ where: { customerId: { in: customerIds } }, select: { customerId: true, status: true, heldAt: true } }) : none,
    customerIds.length && opts.clinical
      ? prisma.inBodyTest.groupBy({ by: ["customerId"], where: { customerId: { in: customerIds } }, _max: { testedAt: true } })
      : none,
    customerIds.length && opts.clinical ? prisma.cancellationRequest.groupBy({ by: ["customerId"], where: { customerId: { in: customerIds } }, _count: { _all: true } }) : none,
    customerIds.length && opts.clinical
      ? prisma.customerNote.groupBy({ by: ["customerId"], where: { customerId: { in: customerIds }, deletedAt: null }, _count: { _all: true } })
      : none,
    customerIds.length && opts.clinical ? prisma.crmNote.groupBy({ by: ["customerId"], where: { customerId: { in: customerIds } }, _count: { _all: true } }) : none,
    handlerIds.length ? prisma.user.findMany({ where: { id: { in: handlerIds } }, select: { id: true, name: true, email: true } }) : none,
  ]);
  const holds = await patientHolds(customerIds);
  const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
  const countOf = (list: { customerId: string | null; _count: { _all: number } }[], id: string) => list.find((x) => x.customerId === id)?._count._all ?? 0;

  const out = rows.map((r): DisputeRow => {
    const cid = r.customerId;
    const theirSubs = cid ? subs.filter((s) => s.customerId === cid) : [];
    const active = theirSubs.filter((s) => s.status === "active" && !s.heldAt);
    const heldSubs = theirSubs.filter((s) => s.status === "active" && s.heldAt).length;
    const activeSchedules = cid ? schedules.filter((s) => s.customerId === cid && s.status === "active" && !s.heldAt).length : 0;
    const heldSchedules = cid ? schedules.filter((s) => s.customerId === cid && s.status === "active" && s.heldAt).length : 0;
    const next = active.map((s) => s.nextPaymentOn).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    const ended = theirSubs.map((s) => s.cancelledAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    const handler = r.handledById ? handlers.find((u) => u.id === r.handledById) : null;
    const first = r.customer?.firstName?.trim() ?? "";
    const last = r.customer?.lastName?.trim() ?? "";
    return {
      id: r.id,
      caseNumber: r.caseNumber,
      status: r.status,
      reason: r.reason,
      cycle: r.cycle,
      amountCents: r.amountCents,
      last4: r.last4,
      cardBrand: r.cardBrand,
      transactionOn: day(r.transactionOn),
      receivedOn: day(r.receivedOn),
      matchedBy: r.matchedBy,
      clinic: r.clinic ? { id: r.clinic.id, name: r.clinic.name.trim() } : null,
      customer: r.customer
        ? {
            id: r.customer.id,
            clinicId: r.customer.clinicId,
            name: [first, last].filter(Boolean).join(" ") || "Patient",
            shortName: [first, last ? `${last[0]}.` : ""].filter(Boolean).join(" ") || "Patient",
            isActive: r.customer.isActive,
          }
        : null,
      implementor: r.customer?.implementor?.name ?? null,
      charge: r.charge
        ? { id: r.charge.id, createdAt: r.charge.createdAt.toISOString(), amountCents: r.charge.amountCents, refundedCents: r.charge.refundedCents, status: r.charge.status }
        : null,
      plan: { active: active.length + activeSchedules, held: heldSubs + heldSchedules, nextPaymentOn: day(next), lastEndedAt: day(ended) },
      billingAction: r.billingAction,
      holds: cid ? holds.get(cid) ?? null : null,
      lastInBodyOn: cid && opts.clinical ? day(scans.find((s) => s.customerId === cid)?._max.testedAt ?? null) : null,
      cancelRequests: cid && opts.clinical ? countOf(requests, cid) : null,
      notesCount: cid && opts.clinical ? countOf(notes, cid) + countOf(crmNotes, cid) : null,
      handled: r.handledAt ? { at: r.handledAt.toISOString(), by: handler?.name || handler?.email || null, note: decryptField(r.notes) } : null,
    };
  });
  // Open first (the ones that still need an answer), then the rest; newest received first within each.
  return out;
}
