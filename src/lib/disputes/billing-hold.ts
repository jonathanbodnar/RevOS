/**
 * Holding billing when a card is disputed (JB, Dec 2026: "Stop billing,
 * alert"). RevOS never resolves a case (docs/disputes.md); it only stops
 * charging the card the bank has a dispute on, until a person decides.
 *
 * When a new case arrives (any reason, not already reversed; never the cases
 * of the very first import, which are history):
 *   - the plan the disputed charge came from is put on hold, and so is every
 *     other active plan of the patient that charges the disputed card;
 *   - the disputed card (and its duplicate rows: same patient, last 4 and
 *     expiry) is blocked from every charge path (payments.ts refuses it);
 *   - plans on other cards keep billing; the alert names them.
 * A held plan is skipped by the billing run with outcome "held": no charge,
 * no retry, no failed payment, no dunning or update-card texts. Resuming it
 * (super admin or billing) takes a next billing date and a card that isn't
 * blocked; unblocking a card is separate (super admin only).
 *
 * The first run after this shipped also blocks the cards of the historic
 * cases, but only those no active plan uses (the others are left for JB).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { addFrequency, parseScheduleItems } from "../billing";
import { BLOCKED_CARD_MESSAGE } from "./blocked";

export const HOLD_REASON = "card_disputed";
export const BLOCK_REASON = "disputed";
export { BLOCKED_CARD_MESSAGE };

export class HoldError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type PlanRef = { kind: "subscription" | "schedule"; id: string };
export type HoldOutcome = {
  action: "held" | "nothing_to_hold" | "historic" | "historic_in_use" | "reversed" | "unmatched";
  held: PlanRef[];
  blockedCardIds: string[];
  /** The patient's active plans on other cards: still billing. */
  stillBilling: (PlanRef & { last4: string | null; nextOn: Date | null })[];
};

/** The patient's card rows that are this card: the row itself and its duplicates (same last 4 and expiry). */
async function sameCardRows(customerId: string, card: { id: string | null; last4: string | null }): Promise<{ id: string; lastDigits: string | null }[]> {
  const row = card.id ? await prisma.paymentMethod.findUnique({ where: { id: card.id }, select: { id: true, lastDigits: true, expMonth: true, expYear: true, customerId: true } }) : null;
  const last4 = row?.lastDigits ?? card.last4;
  if (!last4) return row ? [{ id: row.id, lastDigits: row.lastDigits }] : [];
  const rows = await prisma.paymentMethod.findMany({
    where: { customerId, lastDigits: last4, ...(row ? { expMonth: row.expMonth, expYear: row.expYear } : {}) },
    select: { id: true, lastDigits: true },
  });
  return row && !rows.some((r) => r.id === row.id) ? [...rows, { id: row.id, lastDigits: row.lastDigits }] : rows;
}

/** The plan a charge came from, where RevOS can tell (billing attempts, plan items, the payment link). */
async function planOfCharge(charge: { id: string; customerId: string; fortisTransactionId: string | null; paymentLinkId: string | null }): Promise<PlanRef[]> {
  const out: PlanRef[] = [];
  const attempts = await prisma.billingAttempt.findMany({
    where: { OR: [{ chargeId: charge.id }, ...(charge.fortisTransactionId ? [{ fortisTransactionId: charge.fortisTransactionId }] : [])] },
    select: { kind: true, targetId: true },
  });
  for (const a of attempts) out.push({ kind: a.kind === "subscription" ? "subscription" : "schedule", id: a.targetId });
  if (charge.fortisTransactionId) {
    const schedules = await prisma.paymentSchedule.findMany({ where: { customerId: charge.customerId }, select: { id: true, paymentsJson: true } });
    for (const s of schedules) if (parseScheduleItems(s.paymentsJson).some((it) => it.fortisTransactionId === charge.fortisTransactionId)) out.push({ kind: "schedule", id: s.id });
  }
  if (charge.paymentLinkId) {
    for (const s of await prisma.subscription.findMany({ where: { customerId: charge.customerId, paymentLinkId: charge.paymentLinkId }, select: { id: true } })) out.push({ kind: "subscription", id: s.id });
  }
  const seen = new Set<string>();
  return out.filter((p) => !seen.has(`${p.kind}:${p.id}`) && !!seen.add(`${p.kind}:${p.id}`));
}

/**
 * What a case does to billing, once (Dispute.billingAction records it). New
 * cases hold and block; historic ones only block a card no active plan uses.
 */
export async function applyDisputeBilling(disputeId: string, opts: { historic: boolean; now?: Date }): Promise<HoldOutcome> {
  const now = opts.now ?? new Date();
  const d = await prisma.dispute.findUnique({
    where: { id: disputeId },
    select: { id: true, status: true, customerId: true, clinicId: true, last4: true, billingAction: true, caseNumber: true, charge: { select: { id: true, customerId: true, paymentMethodId: true, fortisTransactionId: true, paymentLinkId: true } } },
  });
  const none: HoldOutcome = { action: "unmatched", held: [], blockedCardIds: [], stillBilling: [] };
  if (!d || d.billingAction) return { ...none, action: (d?.billingAction as HoldOutcome["action"]) ?? "unmatched" };
  const customerId = d.charge?.customerId ?? d.customerId;
  if (!d.charge || !customerId) return none; // matched later: tried again then
  const record = async (action: HoldOutcome["action"]) => {
    await prisma.dispute.updateMany({ where: { id: d.id, billingAction: null }, data: { billingAction: action, billingActionAt: now } });
  };

  const cards = await sameCardRows(customerId, { id: d.charge.paymentMethodId, last4: d.last4 });
  const cardIds = cards.map((c) => c.id);
  const onCard = async () => ({
    subs: cardIds.length ? await prisma.subscription.findMany({ where: { customerId, status: "active", paymentMethodId: { in: cardIds } }, select: { id: true } }) : [],
    schedules: cardIds.length ? await prisma.paymentSchedule.findMany({ where: { customerId, status: "active", paymentMethodId: { in: cardIds } }, select: { id: true } }) : [],
  });

  if (opts.historic) {
    // History: never holds a plan. Blocks the card only if nothing active uses it.
    const inUse = await onCard();
    if (inUse.subs.length || inUse.schedules.length) {
      await record("historic_in_use");
      return { ...none, action: "historic_in_use" };
    }
    const blocked = await blockCards(cardIds, d.id, now);
    if (blocked.length) {
      await logAudit({ actorRole: "SYSTEM", clinicId: d.clinicId, action: "dispute.card_blocked", targetType: "Dispute", targetId: d.id, metadata: { cardIds: blocked, historic: true, caseNumber: d.caseNumber } });
    }
    await record("historic");
    return { ...none, action: "historic", blockedCardIds: blocked };
  }
  if (d.status === "REVERSED") {
    await record("reversed");
    return { ...none, action: "reversed" };
  }

  const source = await planOfCharge({ id: d.charge.id, customerId, fortisTransactionId: d.charge.fortisTransactionId, paymentLinkId: d.charge.paymentLinkId });
  const inUse = await onCard();
  const targets: PlanRef[] = [...source];
  for (const s of inUse.subs) targets.push({ kind: "subscription", id: s.id });
  for (const s of inUse.schedules) targets.push({ kind: "schedule", id: s.id });
  const held: PlanRef[] = [];
  const seen = new Set<string>();
  for (const p of targets) {
    const k = `${p.kind}:${p.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const data = { heldAt: now, heldReason: HOLD_REASON, heldDisputeId: d.id };
    const where = { id: p.id, customerId, status: "active", heldAt: null };
    const r = p.kind === "subscription" ? await prisma.subscription.updateMany({ where, data }) : await prisma.paymentSchedule.updateMany({ where, data });
    if (r.count) held.push(p);
  }
  const blocked = await blockCards(cardIds, d.id, now);
  const stillBilling = await stillBillingFor(customerId);
  if (blocked.length) {
    await logAudit({ actorRole: "SYSTEM", clinicId: d.clinicId, action: "dispute.card_blocked", targetType: "Dispute", targetId: d.id, metadata: { cardIds: blocked, caseNumber: d.caseNumber } });
  }
  await logAudit({
    actorRole: "SYSTEM",
    clinicId: d.clinicId,
    action: "dispute.billing_held",
    targetType: "Dispute",
    targetId: d.id,
    metadata: {
      caseNumber: d.caseNumber,
      subscriptionIds: held.filter((p) => p.kind === "subscription").map((p) => p.id),
      scheduleIds: held.filter((p) => p.kind === "schedule").map((p) => p.id),
      cardIds: blocked,
      stillBilling: stillBilling.map((p) => `${p.kind}:${p.id}`),
    },
  });
  const action = held.length || blocked.length ? "held" : "nothing_to_hold";
  await record(action);
  return { action, held, blockedCardIds: blocked, stillBilling };
}

async function blockCards(ids: string[], disputeId: string, now: Date): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const r = await prisma.paymentMethod.updateMany({ where: { id, blockedAt: null }, data: { blockedAt: now, blockedReason: BLOCK_REASON, blockedDisputeId: disputeId } });
    if (r.count) out.push(id);
  }
  return out;
}

/** The patient's active plans that aren't on hold (they're still billing), with the card each charges. */
export async function stillBillingFor(customerId: string): Promise<HoldOutcome["stillBilling"]> {
  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({ where: { customerId, status: "active", heldAt: null }, select: { id: true, nextPaymentOn: true, paymentMethod: { select: { lastDigits: true } } } }),
    prisma.paymentSchedule.findMany({ where: { customerId, status: "active", heldAt: null }, select: { id: true, paymentsJson: true, paymentMethod: { select: { lastDigits: true } } } }),
  ]);
  return [
    ...subs.map((s) => ({ kind: "subscription" as const, id: s.id, last4: s.paymentMethod?.lastDigits ?? null, nextOn: s.nextPaymentOn })),
    ...schedules.map((s) => {
      const next = parseScheduleItems(s.paymentsJson).filter((it) => it.status === "pending" && it.date).sort((a, b) => (a.date! < b.date! ? -1 : 1))[0];
      return { kind: "schedule" as const, id: s.id, last4: s.paymentMethod?.lastDigits ?? null, nextOn: next?.date ? new Date(`${next.date}T00:00:00Z`) : null };
    }),
  ];
}

/** What a held plan's Resume suggests: its own due date, or tomorrow when that's past. */
export function defaultResumeDay(nextOn: Date | null, now: Date): string {
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const day = nextOn && nextOn > now ? nextOn : tomorrow;
  return day.toISOString().slice(0, 10);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resume a held plan (super admin or billing): bills again from `nextDay`,
 * on `paymentMethodId` when given (one of the patient's cards that isn't
 * blocked), else its own card, which mustn't be blocked.
 */
export async function resumePlan(input: { kind: "subscription" | "schedule"; id: string; nextDay: string; paymentMethodId?: string | null }, actor: { id: string; role: string }, now = new Date()) {
  if (!DAY.test(input.nextDay) || Number.isNaN(Date.parse(`${input.nextDay}T00:00:00Z`))) throw new HoldError("Pick the next billing date.");
  const next = new Date(`${input.nextDay}T00:00:00Z`);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (next < today) throw new HoldError("The next billing date can't be in the past.");
  if (next > addFrequency(today, "yearly")) throw new HoldError("Pick a date within the next year.");
  const plan =
    input.kind === "subscription"
      ? await prisma.subscription.findUnique({ where: { id: input.id }, select: { id: true, customerId: true, clinicId: true, status: true, heldAt: true, heldDisputeId: true, paymentMethodId: true, nextPaymentOn: true } })
      : await prisma.paymentSchedule.findUnique({ where: { id: input.id }, select: { id: true, customerId: true, clinicId: true, status: true, heldAt: true, heldDisputeId: true, paymentMethodId: true, paymentsJson: true } });
  if (!plan) throw new HoldError("That plan wasn't found.", 404);
  if (!plan.heldAt) throw new HoldError("That plan isn't on hold.", 409);
  if (plan.status !== "active") throw new HoldError("That plan isn't active any more.", 409);
  const cardId = input.paymentMethodId || plan.paymentMethodId;
  const card = cardId ? await prisma.paymentMethod.findUnique({ where: { id: cardId }, select: { id: true, customerId: true, isActive: true, blockedAt: true, fortisAccountVaultId: true } }) : null;
  if (!card || card.customerId !== plan.customerId || !card.isActive) throw new HoldError("Pick one of the patient's active cards.");
  if (card.blockedAt) throw new HoldError(input.paymentMethodId ? BLOCKED_CARD_MESSAGE : "This plan's card has a dispute with the bank. Pick a different card to resume it.", 409);

  const cleared = { heldAt: null, heldReason: null, heldDisputeId: null };
  let changed = 0;
  if (input.kind === "subscription") {
    const r = await prisma.subscription.updateMany({
      where: { id: plan.id, heldAt: { not: null }, status: "active" },
      // A new billing day: the period starts over, so earlier declines don't count against it.
      data: { ...cleared, paymentMethodId: card.id, nextPaymentOn: next, billingAnchorOn: next, consecutiveFailures: 0 },
    });
    changed = r.count;
  } else {
    // An installment plan keeps its dates; one due before the new day moves to it.
    const items = parseScheduleItems((plan as { paymentsJson: string | null }).paymentsJson);
    for (const it of items) if (it.status === "pending" && it.date && it.date < input.nextDay) it.date = input.nextDay;
    const r = await prisma.paymentSchedule.updateMany({
      where: { id: plan.id, heldAt: { not: null }, status: "active" },
      data: { ...cleared, paymentMethodId: card.id, paymentsJson: JSON.stringify(items) },
    });
    changed = r.count;
  }
  if (!changed) throw new HoldError("Someone changed this plan just now. Reload and try again.", 409);
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: plan.clinicId,
    action: "dispute.billing_resumed",
    targetType: input.kind === "subscription" ? "Subscription" : "PaymentSchedule",
    targetId: plan.id,
    metadata: { disputeId: plan.heldDisputeId, nextDay: input.nextDay, paymentMethodId: card.id, cardChanged: card.id !== plan.paymentMethodId },
  });
  return { ok: true as const };
}

/** Unblock a disputed card (super admin only): RevOS may charge it again. Its held plans stay held until resumed. */
export async function unblockCard(paymentMethodId: string, actor: { id: string; role: string }) {
  const card = await prisma.paymentMethod.findUnique({ where: { id: paymentMethodId }, select: { id: true, blockedAt: true, blockedDisputeId: true, customer: { select: { clinicId: true } } } });
  if (!card) throw new HoldError("That card wasn't found.", 404);
  if (!card.blockedAt) throw new HoldError("That card isn't blocked.", 409);
  await prisma.paymentMethod.updateMany({ where: { id: card.id, blockedAt: { not: null } }, data: { blockedAt: null, blockedReason: null, blockedDisputeId: null } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: card.customer?.clinicId ?? null,
    action: "dispute.card_unblocked",
    targetType: "PaymentMethod",
    targetId: card.id,
    metadata: { disputeId: card.blockedDisputeId },
  });
  return { ok: true as const };
}

/** A held plan as the hold controls show it (patient page, Admin → Disputes). */
export type HeldPlanView = {
  kind: "subscription" | "schedule";
  id: string;
  label: string;
  /** When it was due (YYYY-MM-DD), or null. */
  dueOn: string | null;
  /** What Resume suggests: its due date, or tomorrow when that's past. */
  defaultDay: string;
  cardId: string | null;
  heldOn: string;
};
export type HoldCardView = { id: string; last4: string | null; blocked: boolean };
export type PatientHolds = { plans: HeldPlanView[]; cards: HoldCardView[] };

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Each patient's held plans and active cards (blocked ones flagged), for the hold controls. */
export async function patientHolds(customerIds: string[], now = new Date()): Promise<Map<string, PatientHolds>> {
  const out = new Map<string, PatientHolds>();
  const ids = [...new Set(customerIds)].filter(Boolean);
  if (!ids.length) return out;
  const [subs, schedules, cards] = await Promise.all([
    prisma.subscription.findMany({ where: { customerId: { in: ids }, status: "active", heldAt: { not: null } }, select: { id: true, customerId: true, amountCents: true, frequency: true, nextPaymentOn: true, paymentMethodId: true, heldAt: true } }),
    prisma.paymentSchedule.findMany({ where: { customerId: { in: ids }, status: "active", heldAt: { not: null } }, select: { id: true, customerId: true, totalAmountCents: true, paymentsJson: true, paymentMethodId: true, heldAt: true } }),
    prisma.paymentMethod.findMany({ where: { customerId: { in: ids }, isActive: true }, select: { id: true, customerId: true, lastDigits: true, blockedAt: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }] }),
  ]);
  const get = (id: string) => {
    let v = out.get(id);
    if (!v) out.set(id, (v = { plans: [], cards: [] }));
    return v;
  };
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  for (const s of subs) {
    get(s.customerId).plans.push({ kind: "subscription", id: s.id, label: `${money(s.amountCents)} ${s.frequency} subscription`, dueOn: day(s.nextPaymentOn), defaultDay: defaultResumeDay(s.nextPaymentOn, now), cardId: s.paymentMethodId, heldOn: day(s.heldAt)! });
  }
  for (const s of schedules) {
    const next = parseScheduleItems(s.paymentsJson).filter((it) => it.status === "pending" && it.date).sort((a, b) => (a.date < b.date ? -1 : 1))[0];
    const due = next ? new Date(`${next.date}T00:00:00Z`) : null;
    get(s.customerId).plans.push({ kind: "schedule", id: s.id, label: `${money(s.totalAmountCents)} payment plan`, dueOn: day(due), defaultDay: defaultResumeDay(due, now), cardId: s.paymentMethodId, heldOn: day(s.heldAt)! });
  }
  for (const c of cards) {
    // Only patients with something held or blocked get controls.
    if (!out.has(c.customerId) && !c.blockedAt) continue;
    get(c.customerId).cards.push({ id: c.id, last4: c.lastDigits, blocked: !!c.blockedAt });
  }
  // A patient seen only through a blocked card still needs all their cards listed (to pick one on resume).
  for (const c of cards) {
    const v = out.get(c.customerId);
    if (v && !v.cards.some((x) => x.id === c.id)) v.cards.push({ id: c.id, last4: c.lastDigits, blocked: !!c.blockedAt });
  }
  return out;
}
