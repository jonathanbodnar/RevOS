/**
 * Anomaly checks for billing and churn (RevOS 2.0 plan, "Lisa's anomaly
 * queue"): cases where the facts don't agree. Each check reads the database
 * as it is now and returns one item per patient; src/lib/anomalies/run.ts
 * keeps the queue in step. Thresholds come from ChurnSettings.
 *
 * Titles and details use absolute dates and amounts, never "N days ago", so
 * the same facts always read the same (a changed text reopens a resolved
 * item), and never patient names (the queue page shows the patient).
 */
import { prisma } from "../prisma";
import { formatMoneyCents } from "../format";
import { usMobile } from "../phone";
import { FOLLOW_UP_CLOSED } from "../follow-up";
import { loadChurnSettings } from "../churn/settings";
import { UNDECIDED, reasonLabel } from "../churn/vocab";
import type { AnomalyCheck, AnomalyItem } from "./types";

const DAY_MS = 86_400_000;
/** A paid charge this big (or bigger) can be a down payment; renewals are $250-ish. */
export const DOWN_PAYMENT_MIN_CENTS = 50_000;

/** "Dec 3, 2026": the UTC calendar day, as billing dates are stored. */
export function dayLabel(d: Date): string {
  return d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
}
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);
const patientHref = (customerId: string) => `/clinic/customers/${customerId}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function earliest<T>(rows: T[], at: (r: T) => Date): T | undefined {
  return rows.reduce<T | undefined>((best, r) => (!best || at(r) < at(best) ? r : best), undefined);
}
function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return out;
}
function planLabel(p: { amountCents: number; frequency?: string | null }) {
  return p.frequency ? `${formatMoneyCents(p.amountCents)} ${p.frequency}` : `${formatMoneyCents(p.amountCents)} installment plan`;
}

/** Each patient's active plans (subscriptions and installment plans). */
async function activePlansFor(customerIds: string[]) {
  if (!customerIds.length) return new Map<string, { id: string; amountCents: number; frequency: string | null; nextPaymentOn: Date | null; createdAt: Date }[]>();
  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { customerId: { in: customerIds }, status: "active" },
      select: { id: true, customerId: true, amountCents: true, frequency: true, nextPaymentOn: true, createdAt: true },
    }),
    prisma.paymentSchedule.findMany({
      where: { customerId: { in: customerIds }, status: "active" },
      select: { id: true, customerId: true, totalAmountCents: true, createdAt: true },
    }),
  ]);
  return groupBy(
    [
      ...subs.map((s) => ({ ...s, frequency: s.frequency as string | null })),
      ...schedules.map((s) => ({ id: s.id, customerId: s.customerId, amountCents: s.totalAmountCents, frequency: null, nextPaymentOn: null, createdAt: s.createdAt })),
    ],
    (p) => p.customerId,
  );
}

// ── 1. The first $250 starts 30 days after the down payment ─────────────────

export const rmrStartCheck: AnomalyCheck = {
  kind: "rmr_start",
  label: "First monthly payment not 30 days after the down payment",
  async run(now) {
    const s = await loadChurnSettings();
    const windowStart = daysBefore(now, s.lookbackDays);
    // The down payment: the earliest of a big paid charge, a Care Credit entry
    // or a flash report sale, over the patient's whole history.
    const [charges, careCredits, consults] = await Promise.all([
      prisma.charge.findMany({
        where: { status: { in: ["paid", "pending"] }, amountCents: { gte: DOWN_PAYMENT_MIN_CENTS } },
        select: { customerId: true, createdAt: true },
      }),
      prisma.careCredit.findMany({ select: { customerId: true, collectedOn: true } }),
      prisma.flashConsult.findMany({
        where: { status: "sold", customerId: { not: null }, downPaymentDay: { not: null } },
        select: { customerId: true, downPaymentDay: true },
      }),
    ]);
    const downPayment = new Map<string, Date>();
    const note = (id: string | null, at: Date) => {
      if (!id || Number.isNaN(at.getTime())) return;
      const cur = downPayment.get(id);
      if (!cur || at < cur) downPayment.set(id, at);
    };
    for (const c of charges) note(c.customerId, c.createdAt);
    for (const c of careCredits) note(c.customerId, c.collectedOn);
    for (const c of consults) note(c.customerId, new Date(`${c.downPaymentDay}T00:00:00Z`));
    const ids = [...downPayment.entries()].filter(([, at]) => at >= windowStart).map(([id]) => id);
    if (!ids.length) return [];

    const [customers, subs] = await Promise.all([
      prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, clinicId: true, isActive: true } }),
      prisma.subscription.findMany({
        where: { customerId: { in: ids } },
        select: { customerId: true, startOn: true, createdAt: true, restartedFromId: true },
      }),
    ]);
    const subsBy = groupBy(subs.filter((x) => !x.restartedFromId), (x) => x.customerId);
    const items: AnomalyItem[] = [];
    for (const c of customers) {
      if (!c.isActive) continue;
      const dp = utcDay(downPayment.get(c.id)!);
      const expected = new Date(dp.getTime() + 30 * DAY_MS);
      const first = earliest(subsBy.get(c.id) ?? [], (x) => x.startOn ?? x.createdAt);
      if (!first) {
        if (now.getTime() < expected.getTime() + s.rmrToleranceDays * DAY_MS) continue;
        items.push({
          kind: "rmr_start",
          clinicId: c.clinicId,
          customerId: c.id,
          title: "No monthly plan after the down payment",
          detail: `Down payment ${dayLabel(dp)}. No monthly plan has started; it was due about ${dayLabel(expected)}.`,
          since: expected,
          href: patientHref(c.id),
        });
        continue;
      }
      const start = utcDay(first.startOn ?? first.createdAt);
      const off = Math.round((start.getTime() - expected.getTime()) / DAY_MS);
      if (Math.abs(off) <= s.rmrToleranceDays) continue;
      items.push({
        kind: "rmr_start",
        clinicId: c.clinicId,
        customerId: c.id,
        title: "First monthly payment off schedule",
        detail: `Down payment ${dayLabel(dp)}. First monthly payment ${dayLabel(start)}, ${plural(Math.abs(off), "day")} ${off > 0 ? "late" : "early"} (due about ${dayLabel(expected)}).`,
        since: start < expected ? start : expected,
        href: patientHref(c.id),
      });
    }
    return items;
  },
};

// ── 2. A cancel was requested, but billing is still running ─────────────────

export const cancelBillingRunningCheck: AnomalyCheck = {
  kind: "cancel_billing_running",
  label: "Cancel requested, billing still running",
  async run(now) {
    const s = await loadChurnSettings();
    const requests = await prisma.cancellationRequest.findMany({
      where: { OR: [{ status: { in: [...UNDECIDED] } }, { outcome: "cancelled" }] },
      select: { customerId: true, clinicId: true, status: true, outcome: true, receivedAt: true, decidedAt: true },
      orderBy: { receivedAt: "asc" },
    });
    if (!requests.length) return [];
    const ids = [...new Set(requests.map((r) => r.customerId))];
    const [plans, paid] = await Promise.all([
      activePlansFor(ids),
      prisma.charge.findMany({
        where: { customerId: { in: ids }, status: "paid" },
        select: { customerId: true, createdAt: true, amountCents: true },
      }),
    ]);
    const paidBy = groupBy(paid, (c) => c.customerId);
    const items = new Map<string, AnomalyItem>();
    for (const r of requests) {
      if (items.has(r.customerId)) continue;
      const active = plans.get(r.customerId) ?? [];
      const base = { kind: "cancel_billing_running", clinicId: r.clinicId, customerId: r.customerId, href: patientHref(r.customerId) };
      if ((UNDECIDED as readonly string[]).includes(r.status)) {
        const after = (paidBy.get(r.customerId) ?? []).filter((c) => c.createdAt > r.receivedAt);
        if (after.length) {
          const total = after.reduce((n, c) => n + c.amountCents, 0);
          items.set(r.customerId, {
            ...base,
            title: "Charged after asking to cancel",
            detail: `Asked to cancel ${dayLabel(r.receivedAt)}. Charged ${formatMoneyCents(total)} since (${plural(after.length, "payment")}).`,
            since: earliest(after, (c) => c.createdAt)!.createdAt,
          });
        } else if (active.length && now.getTime() - r.receivedAt.getTime() > s.cancelOpenDays * DAY_MS) {
          const next = active.map((p) => p.nextPaymentOn).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
          items.set(r.customerId, {
            ...base,
            title: "Cancel request waiting, billing still on",
            detail: `Asked to cancel ${dayLabel(r.receivedAt)}. ${plural(active.length, "plan")} still billing${next ? `; next payment ${dayLabel(next)}` : ""}.`,
            since: r.receivedAt,
          });
        }
      } else if (r.decidedAt) {
        // Plans from before the decision only: a patient may come back later.
        const left = active.filter((p) => p.createdAt <= r.decidedAt!);
        if (left.length) {
          items.set(r.customerId, {
            ...base,
            title: "Cancelled, but billing is still on",
            detail: `Cancel decided ${dayLabel(r.decidedAt)}. Still active: ${left.map(planLabel).join(", ")}.`,
            since: r.decidedAt,
          });
        }
      }
    }
    return [...items.values()];
  },
};

// ── 3. A cancellation has no written-notice date or no refund decision ──────

export const cancelMissingDetailsCheck: AnomalyCheck = {
  kind: "cancel_missing_details",
  label: "Cancellation missing written notice or refund decision",
  async run() {
    const requests = await prisma.cancellationRequest.findMany({
      where: { outcome: "cancelled", OR: [{ writtenNoticeOn: null }, { refundDecision: null }] },
      select: { customerId: true, clinicId: true, reason: true, writtenNoticeOn: true, refundDecision: true, receivedAt: true, decidedAt: true },
      orderBy: { receivedAt: "asc" },
    });
    const items = new Map<string, AnomalyItem>();
    for (const r of requests) {
      if (items.has(r.customerId)) continue;
      const missing = [!r.writtenNoticeOn && "written-notice date", !r.refundDecision && "refund decision"].filter(Boolean);
      const when = r.decidedAt ?? r.receivedAt;
      items.set(r.customerId, {
        kind: "cancel_missing_details",
        clinicId: r.clinicId,
        customerId: r.customerId,
        title: "Cancellation missing details",
        detail: `Cancelled ${dayLabel(when)} (${reasonLabel(r.reason)}). Missing: ${missing.join(" and ")}.`,
        since: when,
        href: patientHref(r.customerId),
      });
    }
    return [...items.values()];
  },
};

// ── 4. A patient marked inactive is still being charged ─────────────────────

export const inactiveStillBillingCheck: AnomalyCheck = {
  kind: "inactive_still_billing",
  label: "Inactive patient still billing",
  async run() {
    const inactive = await prisma.customer.findMany({
      where: { isActive: false },
      select: { id: true, clinicId: true, autoInactiveAt: true, updatedAt: true },
    });
    const plans = await activePlansFor(inactive.map((c) => c.id));
    const items: AnomalyItem[] = [];
    for (const c of inactive) {
      const active = plans.get(c.id);
      if (!active?.length) continue;
      const next = active.map((p) => p.nextPaymentOn).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
      items.push({
        kind: "inactive_still_billing",
        clinicId: c.clinicId,
        customerId: c.id,
        title: "Inactive, still billing",
        detail: `Marked inactive, but still active: ${active.map(planLabel).join(", ")}${next ? `. Next payment ${dayLabel(next)}` : ""}.`,
        since: c.autoInactiveAt ?? c.updatedAt,
        href: patientHref(c.id),
      });
    }
    return items;
  },
};

// ── 5. A card is on file, but no plan is running ────────────────────────────

export const cardNoPlanCheck: AnomalyCheck = {
  kind: "card_no_plan",
  label: "Card on file, no plan running",
  async run(now) {
    const s = await loadChurnSettings();
    const cards = await prisma.paymentMethod.findMany({
      where: { isActive: true, createdAt: { gte: daysBefore(now, s.lookbackDays), lte: daysBefore(now, s.cardNoPlanDays) } },
      select: { customerId: true, createdAt: true },
    });
    const firstCard = new Map<string, Date>();
    for (const c of cards) {
      const cur = firstCard.get(c.customerId);
      if (!cur || c.createdAt < cur) firstCard.set(c.customerId, c.createdAt);
    }
    const ids = [...firstCard.keys()];
    if (!ids.length) return [];
    const [customers, plans] = await Promise.all([
      prisma.customer.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, clinicId: true } }),
      activePlansFor(ids),
    ]);
    return customers
      .filter((c) => !plans.get(c.id)?.length)
      .map((c) => ({
        kind: "card_no_plan",
        clinicId: c.clinicId,
        customerId: c.id,
        title: "Card on file, no plan",
        detail: `Card saved ${dayLabel(firstCard.get(c.id)!)}. No plan is running.`,
        since: firstCard.get(c.id)!,
        href: patientHref(c.id),
      }));
  },
};

// ── 6. A failed payment is still unresolved after N days ────────────────────

export const failedUnresolvedCheck: AnomalyCheck = {
  kind: "failed_unresolved",
  label: "Failed payment not followed up",
  async run(now) {
    const s = await loadChurnSettings();
    const failed = await prisma.charge.findMany({
      where: {
        status: "failed",
        followUpStatus: { notIn: [...FOLLOW_UP_CLOSED] },
        createdAt: { gte: daysBefore(now, s.lookbackDays), lte: daysBefore(now, s.failedUnresolvedDays) },
      },
      select: { customerId: true, clinicId: true, createdAt: true, amountCents: true },
    });
    const ids = [...new Set(failed.map((f) => f.customerId))];
    if (!ids.length) return [];
    const paid = await prisma.charge.findMany({
      where: { customerId: { in: ids }, status: "paid" },
      select: { customerId: true, createdAt: true },
    });
    const lastPaid = new Map<string, Date>();
    for (const p of paid) {
      const cur = lastPaid.get(p.customerId);
      if (!cur || p.createdAt > cur) lastPaid.set(p.customerId, p.createdAt);
    }
    const items: AnomalyItem[] = [];
    for (const [customerId, rows] of groupBy(failed, (f) => f.customerId)) {
      // A payment after the decline settles it, whatever the follow-up says.
      const open = rows.filter((f) => !lastPaid.has(customerId) || f.createdAt > lastPaid.get(customerId)!);
      if (!open.length) continue;
      const first = earliest(open, (f) => f.createdAt)!;
      const latest = open.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      items.push({
        kind: "failed_unresolved",
        clinicId: latest.clinicId,
        customerId,
        title: "Failed payment not followed up",
        detail: `${plural(open.length, "failed payment")} since ${dayLabel(first.createdAt)} (latest ${formatMoneyCents(latest.amountCents)}). No payment since.`,
        since: first.createdAt,
        href: patientHref(customerId),
      });
    }
    return items;
  },
};

// ── 7. The same person appears twice ────────────────────────────────────────

/** A phone number or email shared by more people than this is a placeholder, not a person. */
const MAX_GROUP = 10;

export const duplicatePersonCheck: AnomalyCheck = {
  kind: "duplicate_person",
  label: "Same person twice",
  async run() {
    const [customers, leads, clinics] = await Promise.all([
      prisma.customer.findMany({ select: { id: true, clinicId: true, phone: true, email: true, createdAt: true } }),
      prisma.lead.findMany({ where: { customerId: null }, select: { id: true, clinicId: true, phone: true, createdAt: true } }),
      prisma.clinic.findMany({ select: { id: true, name: true } }),
    ]);
    const clinicName = new Map(clinics.map((c) => [c.id, c.name]));

    // Patients linked by a shared phone number or email (union-find).
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      const p = parent.get(x) ?? x;
      if (p === x) return x;
      const root = find(p);
      parent.set(x, root);
      return root;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    const byPhone = groupBy(customers.filter((c) => usMobile(c.phone ?? "")), (c) => usMobile(c.phone ?? "")!);
    const byEmail = groupBy(
      customers.filter((c) => (c.email ?? "").includes("@")),
      (c) => c.email!.trim().toLowerCase(),
    );
    const shared = new Map<string, Set<string>>(); // customer id → "phone" / "email"
    for (const [what, groups] of [["phone", byPhone], ["email", byEmail]] as const) {
      for (const list of groups.values()) {
        if (list.length < 2 || list.length > MAX_GROUP) continue;
        for (const c of list) {
          union(list[0].id, c.id);
          shared.set(c.id, (shared.get(c.id) ?? new Set()).add(what));
        }
      }
    }
    const items = new Map<string, AnomalyItem>();
    const groups = groupBy(customers.filter((c) => shared.has(c.id)), (c) => find(c.id));
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const sorted = [...list].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const first = sorted[0];
      const what = new Set(list.flatMap((c) => [...(shared.get(c.id) ?? [])]));
      const shares = what.size === 2 ? "a phone number and an email" : what.has("phone") ? "a phone number" : "an email";
      const where = [...new Set(list.map((c) => (c.clinicId ? clinicName.get(c.clinicId) ?? "Unknown clinic" : "No clinic")))].sort();
      items.set(first.id, {
        kind: "duplicate_person",
        clinicId: first.clinicId,
        customerId: first.id,
        title: "Possible duplicate patient",
        detail: `${list.length} patient records share ${shares} (${where.join(", ")}).`,
        since: sorted[sorted.length - 1].createdAt,
        href: patientHref(first.id),
      });
    }

    // A call center lead with a patient's phone number, not linked to them.
    const patientByClinicPhone = new Map<string, (typeof customers)[number]>();
    for (const c of customers) {
      const p = usMobile(c.phone ?? "");
      if (p && c.clinicId && !patientByClinicPhone.has(`${c.clinicId}:${p}`)) patientByClinicPhone.set(`${c.clinicId}:${p}`, c);
    }
    for (const l of leads) {
      const c = patientByClinicPhone.get(`${l.clinicId}:${l.phone}`);
      if (!c) continue;
      const line = "A call center lead has this patient's phone number but isn't linked to them.";
      const cur = items.get(c.id);
      if (cur) {
        if (!cur.detail.includes(line)) cur.detail = `${cur.detail} ${line}`;
        continue;
      }
      items.set(c.id, {
        kind: "duplicate_person",
        clinicId: c.clinicId,
        customerId: c.id,
        title: "Lead not linked to the patient",
        detail: line,
        since: l.createdAt > c.createdAt ? l.createdAt : c.createdAt,
        href: patientHref(c.id),
      });
    }
    return [...items.values()];
  },
};

// ── 8. Push: sold, and still no card after N days ───────────────────────────

export const pushNoCardCheck: AnomalyCheck = {
  kind: "push_no_card",
  label: "Sold, no card yet",
  async run(now) {
    const s = await loadChurnSettings();
    const fromDay = daysBefore(now, s.lookbackDays).toISOString().slice(0, 10);
    const toDay = daysBefore(now, s.pushNoCardDays).toISOString().slice(0, 10);
    const consults = await prisma.flashConsult.findMany({
      where: { status: { in: ["sold", "push"] } },
      select: { id: true, reportId: true, customerId: true, status: true, time: true },
    });
    const reports = consults.length
      ? await prisma.flashReport.findMany({
          where: { id: { in: [...new Set(consults.map((c) => c.reportId))] }, day: { gte: fromDay, lte: toDay } },
          select: { id: true, clinicId: true, day: true },
        })
      : [];
    const reportById = new Map(reports.map((r) => [r.id, r]));
    const inWindow = consults.filter((c) => reportById.has(c.reportId));

    // Plans running with no card, started long enough ago.
    const plans = await prisma.subscription.findMany({
      where: { status: "active", createdAt: { lte: daysBefore(now, s.pushNoCardDays) } },
      select: { customerId: true, clinicId: true, amountCents: true, frequency: true, nextPaymentOn: true, createdAt: true },
    });
    const ids = [...new Set([...inWindow.map((c) => c.customerId), ...plans.map((p) => p.customerId)].filter((x): x is string => !!x))];
    const [cards, customers] = ids.length
      ? await Promise.all([
          prisma.paymentMethod.findMany({ where: { customerId: { in: ids }, isActive: true }, select: { customerId: true } }),
          prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, clinicId: true, isActive: true } }),
        ])
      : [[], []];
    const hasCard = new Set(cards.map((c) => c.customerId));
    const customerById = new Map(customers.map((c) => [c.id, c]));

    const items = new Map<string, AnomalyItem>();
    for (const c of inWindow.sort((a, b) => reportById.get(a.reportId)!.day.localeCompare(reportById.get(b.reportId)!.day))) {
      const report = reportById.get(c.reportId)!;
      const day = new Date(`${report.day}T00:00:00Z`);
      const result = c.status === "push" ? "Push" : "Sold";
      if (c.customerId) {
        const customer = customerById.get(c.customerId);
        if (!customer?.isActive || hasCard.has(c.customerId) || items.has(`c:${c.customerId}`)) continue;
        items.set(`c:${c.customerId}`, {
          kind: "push_no_card",
          clinicId: customer.clinicId ?? report.clinicId,
          customerId: c.customerId,
          title: "Sold, no card yet",
          detail: `${result} on the ${dayLabel(day)} flash report. No card on file.`,
          since: day,
          href: patientHref(c.customerId),
        });
      } else if (c.status === "push") {
        const href = `/admin/flash-reports/${report.id}#consult-${c.id}`;
        items.set(`h:${href}`, {
          kind: "push_no_card",
          clinicId: report.clinicId,
          customerId: null,
          title: "Push, no card yet",
          detail: `Push on the ${dayLabel(day)} flash report${c.time ? ` (${c.time} consult)` : ""}. No patient record with a card yet.`,
          since: day,
          href,
        });
      }
    }
    for (const p of plans) {
      const customer = customerById.get(p.customerId);
      if (!customer?.isActive || hasCard.has(p.customerId) || items.has(`c:${p.customerId}`)) continue;
      items.set(`c:${p.customerId}`, {
        kind: "push_no_card",
        clinicId: p.clinicId ?? customer.clinicId,
        customerId: p.customerId,
        title: "Plan running without a card",
        detail: `${planLabel(p)} plan${p.nextPaymentOn ? `, next payment ${dayLabel(p.nextPaymentOn)}` : ""}. No card on file.`,
        since: p.createdAt,
        href: patientHref(p.customerId),
      });
    }
    return [...items.values()];
  },
};

export const churnChecks: AnomalyCheck[] = [
  rmrStartCheck,
  cancelBillingRunningCheck,
  cancelMissingDetailsCheck,
  inactiveStillBillingCheck,
  cardNoPlanCheck,
  failedUnresolvedCheck,
  duplicatePersonCheck,
  pushNoCardCheck,
];
