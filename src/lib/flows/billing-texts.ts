/**
 * Account texts about payments: the welcome at the sale, receipts, the
 * reminder before each renewal, and the card-declined text.
 *
 *   - Welcome: once per patient (key welcome:<customer>), when their first
 *     payment or plan is made on a pay link, a clinic charge or a new
 *     subscription. It stands in for that payment's receipt.
 *   - Receipt: after each payment RevOS takes (key receipt:<charge>).
 *   - Renewal reminder: `preChargeDays` before each renewal RevOS bills (key
 *     precharge:<subscription>:<due day>), from the hourly flows cron.
 *   - Card declined: after a renewal is declined, once per period (key
 *     failed_card:<subscription>:<due day>), with a save-card link; the card
 *     saved through it is put on the plan, so the next retry uses it
 *     (afterCardSaved). The same for a declined payment-plan installment
 *     (key failed_card:schedule:<plan>:<item>): the card saved goes on the
 *     plan for its later installments; the declined one stays with staff
 *     (installments aren't retried).
 *
 * Hooks never throw and never change what was charged: they run after the
 * payment is saved, and only read billing's records.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { SUPPORT_PHONE } from "../sms-program";
import { dayKey } from "../billing";
import { clinicTextInfo } from "../texting/appointments";
import { loadTextingSettings, type TextingSettings } from "../texting/send";
import { flowSettingsCache } from "./config";
import { money, preChargeDue, shortDate, shortDay, DAY_MS } from "./rules";
import { accountTextsOn, saveCardLinkFor, safely, sendFlowText, type FlowTextResult } from "./send";
import { isPaused } from "./settings";
import { renderTemplate } from "./templates";

/** Where a payment came from: a sale (may welcome them) or a later payment. */
export type PaymentSource = "pay_link" | "clinic_charge" | "subscription" | "renewal" | "installment" | "fee";
const SALE_SOURCES = new Set<PaymentSource>(["pay_link", "clinic_charge", "subscription"]);

/** Payments and plans older than this make it not their first sale. */
const FIRST_SALE_WINDOW_MS = 30 * 60_000;

const supportPhone = () => SUPPORT_PHONE ?? "";

async function firstSale(customerId: string, at: Date): Promise<boolean> {
  const before = new Date(at.getTime() - FIRST_SALE_WINDOW_MS);
  const [charges, subs, schedules] = await Promise.all([
    prisma.charge.count({ where: { customerId, status: { in: ["paid", "refunded"] }, createdAt: { lt: before } } }),
    prisma.subscription.count({ where: { customerId, createdAt: { lt: before } } }),
    prisma.paymentSchedule.count({ where: { customerId, createdAt: { lt: before } } }),
  ]);
  return charges + subs + schedules === 0;
}

function cardWords(last4: string | null | undefined): string {
  return last4 && /^\d{4}$/.test(last4) ? `ending in ${last4}` : "on file";
}

/**
 * After a payment or a new plan. Never throws. `chargeId` (or the Fortis id)
 * keys the receipt; a plan with nothing charged today (a later first charge)
 * can still be the welcome.
 */
export async function paymentTexts(input: {
  customerId: string;
  clinicId: string | null;
  source: PaymentSource;
  chargeId?: string | null;
  fortisTransactionId?: string | null;
  amountCents?: number | null;
  at?: Date;
  texting?: TextingSettings;
}): Promise<{ welcome?: FlowTextResult; receipt?: FlowTextResult } | null> {
  return safely(`payment texts (${input.source})`, async () => {
    const texting = input.texting ?? (await loadTextingSettings());
    if (!accountTextsOn(texting)) return {};
    const at = input.at ?? new Date();
    const customer = await prisma.customer.findUnique({
      where: { id: input.customerId },
      select: { id: true, firstName: true, phone: true, clinicId: true },
    });
    if (!customer) return {};
    const clinicId = input.clinicId ?? customer.clinicId;
    if (!clinicId) return {};
    const [info, settings] = await Promise.all([clinicTextInfo(clinicId), flowSettingsCache()(clinicId)]);
    if (!info) return {};
    const out: { welcome?: FlowTextResult; receipt?: FlowTextResult } = {};
    const base = { clinicId, customerId: customer.id, phone: customer.phone, texting };

    if (SALE_SOURCES.has(input.source) && !isPaused(settings, "welcome") && (await firstSale(customer.id, at))) {
      out.welcome = await sendFlowText({
        ...base,
        flow: "welcome",
        key: `welcome:${customer.id}`,
        kind: "welcome",
        body: renderTemplate(settings.templates.welcome, { firstName: customer.firstName ?? "", clinic: info.name, supportPhone: supportPhone() }),
      });
      // The welcome stands in for this payment's receipt (marked done, so a
      // repeated hook for the same payment sends no receipt either).
      if (out.welcome.status === "sent" || out.welcome.status === "queued") {
        const ref = input.chargeId ?? input.fortisTransactionId;
        if (ref && !(await prisma.flowEvent.findUnique({ where: { key: `receipt:${ref}` }, select: { id: true } }))) {
          await prisma.flowEvent
            .create({ data: { flow: "receipt", key: `receipt:${ref}`, clinicId, customerId: customer.id, status: "done", detail: "welcome" } })
            .catch(() => null);
        }
        return out;
      }
    }

    const amount = input.amountCents ?? 0;
    const ref = input.chargeId ?? input.fortisTransactionId;
    if (!ref || amount <= 0 || isPaused(settings, "receipt")) return out;
    out.receipt = await sendFlowText({
      ...base,
      flow: "receipt",
      key: `receipt:${ref}`,
      kind: "receipt",
      body: renderTemplate(settings.templates.receipt, {
        firstName: customer.firstName ?? "",
        clinic: info.name,
        amount: money(amount),
        date: shortDate(at, info.tz),
        supportPhone: supportPhone(),
      }),
    });
    return out;
  });
}

/** A billing run's results, as the cron hands them over (src/lib/billing.ts BillingResult). */
type BillingRunResult = { kind: "subscription" | "installment"; targetId: string; periodKey: string; amountCents: number; outcome: string; chargeId?: string };

/**
 * After a billing run (the billing cron hands this to `afterResponse`, so the
 * run never waits on texting): a receipt for each payment, the card-declined
 * text for each declined renewal. Never throws; returns counts, and records
 * them (`flow.billing_texts`) when it sent anything.
 */
export async function billingRunTexts(results: BillingRunResult[], now: Date = new Date()) {
  const counts = { receipts: 0, failedCard: 0, skipped: 0 };
  const texting = await safely("texting settings", () => loadTextingSettings());
  if (!texting || !accountTextsOn(texting)) return { ...counts, texting: "off" as const };
  for (const r of results) {
    if (r.outcome === "paid" && r.chargeId) {
      const chargeId = r.chargeId;
      const charge = await safely("receipt charge", () =>
        prisma.charge.findUnique({ where: { id: chargeId }, select: { customerId: true, clinicId: true, amountCents: true } }),
      );
      if (!charge) continue;
      const res = await paymentTexts({
        customerId: charge.customerId,
        clinicId: charge.clinicId,
        source: r.kind === "subscription" ? "renewal" : "installment",
        chargeId: r.chargeId,
        amountCents: charge.amountCents,
        at: now,
        texting,
      });
      if (res?.receipt?.status === "sent" || res?.receipt?.status === "queued") counts.receipts++;
      else counts.skipped++;
    } else if (r.outcome === "declined") {
      const res =
        r.kind === "subscription"
          ? await failedCardText({ subscriptionId: r.targetId, periodKey: r.periodKey, texting })
          : await failedInstallmentText({ scheduleId: r.targetId, itemId: r.periodKey, amountCents: r.amountCents, texting });
      if (res?.status === "sent" || res?.status === "queued") counts.failedCard++;
      else counts.skipped++;
    }
  }
  if (counts.receipts || counts.failedCard || counts.skipped) {
    await logAudit({ actorRole: "CRON", action: "flow.billing_texts", targetType: "Billing", targetId: "ALL", metadata: counts });
  }
  return { ...counts, texting: "on" as const };
}

/** The card-declined text for one declined payment-plan installment (once per item). */
export async function failedInstallmentText(input: { scheduleId: string; itemId: string; amountCents: number; texting: TextingSettings }): Promise<FlowTextResult | null> {
  return safely("failed installment text", async () => {
    const plan = await prisma.paymentSchedule.findUnique({ where: { id: input.scheduleId }, select: { id: true, customerId: true, clinicId: true, status: true, paymentsJson: true } });
    // A declined last installment can leave the plan "completed": the item says it failed.
    const failedItem = (() => {
      try {
        return (JSON.parse(plan?.paymentsJson ?? "[]") as { id?: unknown; status?: unknown }[]).some((x) => String(x.id) === input.itemId && x.status === "failed");
      } catch {
        return false;
      }
    })();
    if (!plan || !(plan.status === "active" || (plan.status === "completed" && failedItem))) return null;
    const customer = await prisma.customer.findUnique({ where: { id: plan.customerId }, select: { firstName: true, phone: true, clinicId: true } });
    const clinicId = plan.clinicId ?? customer?.clinicId;
    if (!customer || !clinicId) return null;
    const [info, settings] = await Promise.all([clinicTextInfo(clinicId), flowSettingsCache()(clinicId)]);
    if (!info || isPaused(settings, "failed_card")) return null;
    const link = await saveCardLinkFor({ customerId: plan.customerId, clinicId, flow: "failed_card", paymentScheduleId: plan.id });
    if (!link) return { status: "skipped", reason: "no_https_app_url" };
    return sendFlowText({
      flow: "failed_card",
      key: `failed_card:schedule:${plan.id}:${input.itemId}`,
      clinicId,
      customerId: plan.customerId,
      phone: customer.phone,
      kind: "failed_card",
      texting: input.texting,
      body: renderTemplate(settings.templates.failed_card, {
        firstName: customer.firstName ?? "",
        clinic: info.name,
        amount: money(input.amountCents),
        link,
        supportPhone: supportPhone(),
      }),
    });
  });
}

/** The card-declined text for one declined renewal period (once per period). */
export async function failedCardText(input: { subscriptionId: string; periodKey: string; texting: TextingSettings }): Promise<FlowTextResult | null> {
  return safely("failed card text", async () => {
    const sub = await prisma.subscription.findUnique({
      where: { id: input.subscriptionId },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, status: true },
    });
    if (!sub || sub.status !== "active") return null;
    const customer = await prisma.customer.findUnique({ where: { id: sub.customerId }, select: { firstName: true, phone: true, clinicId: true } });
    const clinicId = sub.clinicId ?? customer?.clinicId;
    if (!customer || !clinicId) return null;
    const [info, settings] = await Promise.all([clinicTextInfo(clinicId), flowSettingsCache()(clinicId)]);
    if (!info || isPaused(settings, "failed_card")) return null;
    const link = await saveCardLinkFor({ customerId: sub.customerId, clinicId, flow: "failed_card", subscriptionId: sub.id });
    if (!link) return { status: "skipped", reason: "no_https_app_url" };
    return sendFlowText({
      flow: "failed_card",
      key: `failed_card:${sub.id}:${input.periodKey}`,
      clinicId,
      customerId: sub.customerId,
      phone: customer.phone,
      kind: "failed_card",
      texting: input.texting,
      body: renderTemplate(settings.templates.failed_card, {
        firstName: customer.firstName ?? "",
        clinic: info.name,
        amount: money(sub.amountCents),
        link,
        supportPhone: supportPhone(),
      }),
    });
  });
}

/** The furthest ahead a clinic's renewal reminder can be (FlowSettingsInput max). */
const MAX_NOTICE_DAYS = 14;

/**
 * Renewal reminders that are due now (the hourly flows cron). Only
 * subscriptions RevOS bills (processor fortis): their dates are RevOS's own.
 */
export async function runPreChargeNotices(now: Date, outOfTime: () => boolean = () => false) {
  const counts = { checked: 0, sent: 0, skipped: 0, more: false };
  const texting = await loadTextingSettings();
  if (!accountTextsOn(texting)) return { ...counts, texting: "off" as const };
  const subs = await prisma.subscription.findMany({
    where: { processor: "fortis", status: "active", nextPaymentOn: { gt: now, lte: new Date(now.getTime() + (MAX_NOTICE_DAYS + 1) * DAY_MS) } },
    select: { id: true, clinicId: true, customerId: true, amountCents: true, nextPaymentOn: true, paymentMethodId: true },
    orderBy: { nextPaymentOn: "asc" },
    take: 500,
  });
  const settingsFor = flowSettingsCache();
  const infos = new Map<string, Awaited<ReturnType<typeof clinicTextInfo>>>();
  for (const sub of subs) {
    if (outOfTime()) {
      counts.more = true;
      break;
    }
    if (!sub.nextPaymentOn) continue;
    // Is it due? (Only then look the patient up.)
    const early = sub.clinicId ? await settingsFor(sub.clinicId) : null;
    if (early && (isPaused(early, "precharge") || !preChargeDue({ nextPaymentOn: sub.nextPaymentOn, now, days: early.preChargeDays }))) continue;
    const customer = await prisma.customer.findUnique({ where: { id: sub.customerId }, select: { firstName: true, phone: true, clinicId: true } });
    const clinicId = sub.clinicId ?? customer?.clinicId;
    if (!customer || !clinicId) continue;
    const settings = await settingsFor(clinicId);
    if (isPaused(settings, "precharge") || !preChargeDue({ nextPaymentOn: sub.nextPaymentOn, now, days: settings.preChargeDays })) continue;
    counts.checked++;
    if (!infos.has(clinicId)) infos.set(clinicId, await clinicTextInfo(clinicId));
    const info = infos.get(clinicId);
    if (!info) continue;
    const card = sub.paymentMethodId ? await prisma.paymentMethod.findUnique({ where: { id: sub.paymentMethodId }, select: { lastDigits: true } }) : null;
    const res = await safely("renewal reminder", () =>
      sendFlowText({
        flow: "precharge",
        key: `precharge:${sub.id}:${dayKey(sub.nextPaymentOn!)}`,
        clinicId,
        customerId: sub.customerId,
        phone: customer.phone,
        kind: "precharge",
        texting,
        body: renderTemplate(settings.templates.precharge, {
          firstName: customer.firstName ?? "",
          clinic: info.name,
          amount: money(sub.amountCents),
          // Billing's due date is a UTC calendar day.
          date: shortDay(dayKey(sub.nextPaymentOn!)),
          card: cardWords(card?.lastDigits),
          supportPhone: supportPhone(),
        }),
      }),
    );
    if (res?.status === "sent" || res?.status === "queued") counts.sent++;
    else if (res?.status !== "duplicate") counts.skipped++;
  }
  return { ...counts, texting: "on" as const };
}

/**
 * A card was saved through a save-card link. Renewals that are being retried
 * after a decline (or that have no usable card) move to the new card, so the
 * next scheduled retry uses it; nothing is charged now. Card requests for
 * this patient stop. Never throws.
 */
/**
 * The plans a card saved from the save-card link takes over: a subscription
 * whose renewal is being retried after a decline or whose card can't be
 * charged, and a payment plan the link was sent for (a declined installment)
 * or whose card can't be charged. (One already on the new card stays put.)
 * The save-card page's recurring-billing box describes exactly these.
 */
export async function plansForNewCard(customerId: string, linkScheduleIds: string[] = []) {
  const usableCard = async (id: string | null) => {
    const card = id ? await prisma.paymentMethod.findUnique({ where: { id }, select: { isActive: true, fortisAccountVaultId: true } }) : null;
    return !!card?.isActive && !!card.fortisAccountVaultId;
  };
  const subs = await prisma.subscription.findMany({
    where: { customerId, status: "active", processor: "fortis" },
    // Oldest first, so the save-card box reads the same on the page and in the route.
    orderBy: { createdAt: "asc" },
    select: { id: true, paymentMethodId: true, consecutiveFailures: true, amountCents: true, frequency: true, nextPaymentOn: true },
  });
  const plans = await prisma.paymentSchedule.findMany({
    where: { customerId, status: "active", processor: "fortis" },
    orderBy: { createdAt: "asc" },
    select: { id: true, paymentMethodId: true, paymentsJson: true },
  });
  const movingSubs: typeof subs = [];
  for (const s of subs) {
    if ((s.consecutiveFailures ?? 0) === 0 && (await usableCard(s.paymentMethodId))) continue;
    movingSubs.push(s);
  }
  const movingPlans: typeof plans = [];
  for (const p of plans) {
    if (!linkScheduleIds.includes(p.id) && (await usableCard(p.paymentMethodId))) continue;
    movingPlans.push(p);
  }
  return { subs: movingSubs, plans: movingPlans };
}

export async function afterCardSaved(input: { customerId: string; paymentMethodId: string; clinicId: string | null; paymentScheduleIds?: string[] }) {
  return safely("after card saved", async () => {
    const moving = await plansForNewCard(input.customerId, input.paymentScheduleIds ?? []);
    let switched = 0;
    for (const s of moving.subs) {
      if (s.paymentMethodId === input.paymentMethodId) continue;
      await prisma.subscription.update({ where: { id: s.id }, data: { paymentMethodId: input.paymentMethodId } });
      switched++;
      await logAudit({
        actorRole: "CUSTOMER",
        clinicId: input.clinicId,
        action: "subscription.card_from_link",
        targetType: "Subscription",
        targetId: s.id,
        metadata: { oldPaymentMethodId: s.paymentMethodId, newPaymentMethodId: input.paymentMethodId, declinesInARow: s.consecutiveFailures ?? 0 },
      });
    }
    // Payment plans: the plan the link was sent for (a declined installment),
    // or a plan with no usable card, takes the new card for its later installments.
    for (const p of moving.plans) {
      if (p.paymentMethodId === input.paymentMethodId) continue;
      const declined = /"status"\s*:\s*"failed"/.test(p.paymentsJson ?? "");
      await prisma.paymentSchedule.update({ where: { id: p.id }, data: { paymentMethodId: input.paymentMethodId } });
      switched++;
      await logAudit({
        actorRole: "CUSTOMER",
        clinicId: input.clinicId,
        action: "payment_schedule.card_from_link",
        targetType: "PaymentSchedule",
        targetId: p.id,
        metadata: { oldPaymentMethodId: p.paymentMethodId, newPaymentMethodId: input.paymentMethodId, hadDeclined: declined },
      });
    }
    const stopped = await prisma.flowEnrollment.updateMany({
      where: { flow: "card_request", customerId: input.customerId, status: "active" },
      data: { status: "done", stopReason: "card_added", nextAt: null },
    });
    return { switched, stoppedRequests: stopped.count };
  });
}
