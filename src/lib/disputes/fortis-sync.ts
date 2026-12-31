/**
 * Card disputes (chargebacks) from Fortis into RevOS.
 *
 * Fortis's chargeback report lists every case on our location: one row per
 * case (`sequence_case`), naming the disputed sale by its `order_number`. Each
 * run reads the whole report and, per case:
 *   - keeps one Dispute row (upserted by case number) with Fortis's status,
 *     reason, amount and days;
 *   - finds the RevOS charge: the Fortis sale with that order number, then the
 *     charge with that Fortis id. If that finds none, the card's last four, the
 *     exact amount and the sale's day (±3 days) find it when exactly one
 *     charge fits. Otherwise it stays unmatched and the next run tries again;
 *   - numbers the cases on one sale by when they arrived: a 2nd one is a
 *     second chargeback or a pre-arbitration;
 *   - records `dispute.received` (a new case) or `dispute.status_changed`, and
 *     posts the Slack alert the payment-failure alerts use (SLACK_BOT_TOKEN +
 *     SLACK_ALERT_CHANNEL), once per case and status. Each post records
 *     whether Slack accepted it (`dispute.alert`); a refused post is tried
 *     again on the next run.
 * The first import (no Dispute rows yet) posts one summary instead of an
 * alert per old case.
 *
 * It only reads Fortis and never changes a charge or resolves a case. A new
 * case (not one from the first import) holds the patient's billing on the
 * disputed card and blocks the card (./billing-hold.ts), before its alert,
 * so the alert says what was held and what's still billing. Lost
 * chargebacks count like refunds in payouts and reports
 * (./chargeback-math.ts), computed from these rows.
 *
 * Run by /api/cron/disputes-sync every 6 hours; safe to run again at any time.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { fortis, fortisConfigured, type FortisChargeback, type FortisTransaction } from "../fortis";
import { postSlackMessage, type AlertDelivery } from "../notify";
import { formatMoneyCents } from "../format";
import { cycleLabel, disputeDay, disputeStatusLabel } from "./labels";
import { applyDisputeBilling, stillBillingFor } from "./billing-hold";
import { firstDisputeImportAt } from "../payouts/sources";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far either side of the sale's day the card-and-amount match looks. */
export const MATCH_WINDOW_DAYS = 3;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const ORDER_LOOKUP_BATCH = 50;
/** Start no new write or alert after this, so a run answers well inside Cloudflare's 100 s. */
export const DISPUTE_SYNC_BUDGET_MS = 50_000;

export type DisputeCase = {
  caseNumber: string;
  orderNumber: string | null;
  last4: string | null;
  cardBrand: string | null;
  amountCents: number;
  reason: string | null;
  status: string;
  transactionOn: Date | null;
  receivedOn: Date | null;
  cycle: number;
};

export type DisputeSyncResult = {
  ok: true;
  cases: number;
  created: number;
  statusChanged: number;
  newlyMatched: number;
  unmatched: number;
  alerts: { sent: number; refused: number; noDestination: number };
  /** What new cases did to billing this run (billing-hold.ts). */
  billing: { held: number; nothingToHold: number; historic: number; historicInUse: number; reversed: number };
  firstImport: boolean;
  more: boolean;
};

const day = (ts: number | null | undefined) => (typeof ts === "number" && ts > 0 ? new Date(ts * 1000) : null);
const text = (v: unknown) => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s || null;
};

/**
 * The report's rows as cases, with each case's place among the cases on the
 * same sale (by when it arrived, then case number). Rows without a case
 * number can't be kept and are left out.
 */
export function toCases(rows: FortisChargeback[]): DisputeCase[] {
  const seen = new Set<string>();
  const cases: DisputeCase[] = [];
  for (const r of rows) {
    const caseNumber = text(r.sequence_case);
    if (!caseNumber || seen.has(caseNumber)) continue;
    seen.add(caseNumber);
    cases.push({
      caseNumber,
      orderNumber: text(r.order_number),
      last4: text(r.last_four_digits)?.slice(-4) ?? null,
      cardBrand: text(r.account_type),
      amountCents: Math.round(Number(r.transaction_amount) || 0),
      reason: text(r.reason),
      status: (text(r.status) ?? "UNKNOWN").toUpperCase(),
      transactionOn: day(r.transaction_date_ts),
      receivedOn: day(r.date_received_ts),
      cycle: 1,
    });
  }
  const bySale = new Map<string, DisputeCase[]>();
  for (const c of cases) if (c.orderNumber) bySale.set(c.orderNumber, [...(bySale.get(c.orderNumber) ?? []), c]);
  for (const group of bySale.values()) {
    group
      .sort((a, b) => (a.receivedOn?.getTime() ?? 0) - (b.receivedOn?.getTime() ?? 0) || a.caseNumber.localeCompare(b.caseNumber))
      .forEach((c, i) => (c.cycle = i + 1));
  }
  return cases;
}

async function readAllCases(): Promise<FortisChargeback[]> {
  const rows: FortisChargeback[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await fortis.listChargebacks(page, PAGE_SIZE);
    rows.push(...r.list);
    if (!r.more || !r.list.length) break;
  }
  return rows;
}

type Match = { chargeId: string; customerId: string; clinicId: string | null; fortisTransactionId: string | null; matchedBy: "order_number" | "card_amount_date" };

/** Each case's charge, where one can be found (see the header). */
export async function findCharges(cases: DisputeCase[]): Promise<Map<string, Match>> {
  const out = new Map<string, Match>();
  if (!cases.length) return out;
  // 1. The sale by its order number, then the charge with that Fortis id.
  const orders = [...new Set(cases.map((c) => c.orderNumber).filter((o): o is string => !!o))];
  const salesByOrder = new Map<string, FortisTransaction[]>();
  for (let i = 0; i < orders.length; i += ORDER_LOOKUP_BATCH) {
    const batch = orders.slice(i, i + ORDER_LOOKUP_BATCH);
    for (const t of await fortis.findByOrderNumbers(batch)) {
      const o = text(t.order_number);
      // Only the sale itself (not a refund or void of it, should one share the number).
      if (!o || !batch.includes(o) || (t.status_code != null && t.status_code !== 101 && t.status_code !== 102)) continue;
      salesByOrder.set(o, [...(salesByOrder.get(o) ?? []), t]);
    }
  }
  const saleIds = [...salesByOrder.values()].flat().map((t) => t.id);
  const byFortisId = new Map<string, { id: string; customerId: string; clinicId: string | null; fortisTransactionId: string | null; customer: { clinicId: string | null } | null }>();
  if (saleIds.length) {
    const rows = await prisma.charge.findMany({
      where: { fortisTransactionId: { in: saleIds } },
      select: { id: true, customerId: true, clinicId: true, fortisTransactionId: true, customer: { select: { clinicId: true } } },
    });
    for (const r of rows) if (r.fortisTransactionId) byFortisId.set(r.fortisTransactionId, r);
  }
  for (const c of cases) {
    const sales = c.orderNumber ? salesByOrder.get(c.orderNumber) ?? [] : [];
    const charges = sales.map((t) => byFortisId.get(t.id)).filter((x): x is NonNullable<typeof x> => !!x);
    if (charges.length === 1) {
      const ch = charges[0];
      out.set(c.caseNumber, { chargeId: ch.id, customerId: ch.customerId, clinicId: ch.clinicId ?? ch.customer?.clinicId ?? null, fortisTransactionId: ch.fortisTransactionId, matchedBy: "order_number" });
      continue;
    }
    if (charges.length > 1) continue; // Two charges claim one sale: a person decides.
    // 2. The card, the exact amount and the day, when exactly one charge fits.
    if (!c.last4 || !c.transactionOn || c.amountCents <= 0) continue;
    const candidates = await prisma.charge.findMany({
      where: {
        amountCents: c.amountCents,
        status: { in: ["paid", "refunded"] },
        createdAt: { gte: new Date(c.transactionOn.getTime() - MATCH_WINDOW_DAYS * DAY_MS), lte: new Date(c.transactionOn.getTime() + (MATCH_WINDOW_DAYS + 1) * DAY_MS) },
        paymentMethod: { lastDigits: c.last4 },
      },
      select: { id: true, customerId: true, clinicId: true, fortisTransactionId: true, customer: { select: { clinicId: true } } },
      take: 3,
    });
    // A charge already tied to another Fortis sale isn't this one.
    const known = new Set(sales.map((t) => t.id));
    const fits = candidates.filter((ch) => !ch.fortisTransactionId || !sales.length || known.has(ch.fortisTransactionId));
    if (fits.length === 1) {
      const ch = fits[0];
      out.set(c.caseNumber, {
        chargeId: ch.id,
        customerId: ch.customerId,
        clinicId: ch.clinicId ?? ch.customer?.clinicId ?? null,
        fortisTransactionId: ch.fortisTransactionId ?? (sales.length === 1 ? sales[0].id : null),
        matchedBy: "card_amount_date",
      });
    }
  }
  return out;
}

/**
 * What the alert says about the patient's billing now: what this case put on
 * hold, and what's still billing on other cards. The point is whether we're
 * still charging them.
 */
async function planNow(customerId: string | null, disputeId: string): Promise<string> {
  if (!customerId) return "";
  const [heldSubs, heldSchedules, still] = await Promise.all([
    prisma.subscription.findMany({ where: { heldDisputeId: disputeId, heldAt: { not: null } }, select: { nextPaymentOn: true } }),
    prisma.paymentSchedule.count({ where: { heldDisputeId: disputeId, heldAt: { not: null } } }),
    stillBillingFor(customerId),
  ]);
  const parts: string[] = [];
  const held = [
    ...heldSubs.map((s) => `subscription${s.nextPaymentOn ? ` (was due ${disputeDay(s.nextPaymentOn)})` : ""}`),
    ...(heldSchedules ? [`${heldSchedules} payment plan${heldSchedules === 1 ? "" : "s"}`] : []),
  ];
  if (held.length) parts.push(`Billing held for ${held.join(", ")}: the disputed card is blocked. Resume in RevOS if they should keep paying.`);
  if (still.length) {
    parts.push(
      `Still billing: ${still
        .map((p) => `${p.kind === "subscription" ? "subscription" : "payment plan"}${p.last4 ? ` on ••${p.last4}` : ""}${p.nextOn ? `, next ${disputeDay(p.nextOn)}` : ""}`)
        .join("; ")}`,
    );
  }
  return parts.join("\n") || "No active plan";
}

const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type DisputeAlert = {
  kind: "new" | "status";
  previousStatus?: string | null;
  case: Pick<DisputeCase, "amountCents" | "reason" | "status" | "cycle" | "transactionOn" | "receivedOn">;
  clinicName: string | null;
  implementorName: string | null;
  patientName: string | null;
  customerId: string | null;
  plan: string;
};

/**
 * The Slack message for a dispute. The patient's name only when
 * FAILED_PAYMENT_WEBHOOK_INCLUDE_PII is on (as for payment alerts); never
 * their contact details or card.
 */
export function disputeSlackText(a: DisputeAlert, opts: { includePii: boolean; appUrl: string }): string {
  const c = a.case;
  const head =
    a.kind === "new"
      ? `:rotating_light: *Card dispute* · ${slackEscape(a.clinicName ?? "Not matched to a RevOS payment yet")}`
      : `:information_source: *Dispute update* · ${slackEscape(a.clinicName ?? "Not matched to a RevOS payment yet")} · ${slackEscape(disputeStatusLabel(a.previousStatus ?? "?"))} → ${slackEscape(disputeStatusLabel(c.status))}`;
  const lines = [
    head,
    `${formatMoneyCents(c.amountCents)} charged ${disputeDay(c.transactionOn)} · received ${disputeDay(c.receivedOn)} · ${slackEscape(cycleLabel(c.cycle))} case · ${slackEscape(disputeStatusLabel(c.status))}`,
    `Reason: ${slackEscape(c.reason ?? "not given")}`,
  ];
  const who = [opts.includePii && a.patientName ? `Patient: ${slackEscape(a.patientName)}` : null, `Implementor: ${slackEscape(a.implementorName ?? "none")}`]
    .filter(Boolean)
    .join(" · ");
  lines.push(who);
  if (a.plan) lines.push(slackEscape(a.plan));
  const base = opts.appUrl.replace(/\/+$/, "");
  if (base) {
    const links = [a.customerId ? `<${base}/clinic/customers/${a.customerId}|Open the patient in RevOS>` : null, `<${base}/admin/disputes|Admin → Disputes>`].filter(Boolean);
    lines.push(links.join(" · "));
  }
  return lines.join("\n");
}

async function post(textBody: string): Promise<AlertDelivery> {
  return postSlackMessage(process.env.SLACK_ALERT_CHANNEL ?? "", textBody);
}

/** One sync of Fortis's chargeback report into RevOS (see the header). */
export async function syncDisputes(now = new Date(), opts: { budgetMs?: number } = {}): Promise<DisputeSyncResult> {
  if (!fortisConfigured()) throw new Error("Fortis isn't configured.");
  const started = Date.now();
  const outOfTime = () => Date.now() - started > (opts.budgetMs ?? DISPUTE_SYNC_BUDGET_MS);
  const result: DisputeSyncResult = {
    ok: true,
    cases: 0,
    created: 0,
    statusChanged: 0,
    newlyMatched: 0,
    unmatched: 0,
    alerts: { sent: 0, refused: 0, noDestination: 0 },
    billing: { held: 0, nothingToHold: 0, historic: 0, historicInUse: 0, reversed: 0 },
    firstImport: false,
    more: false,
  };

  const cases = toCases(await readAllCases());
  result.cases = cases.length;
  result.firstImport = (await prisma.dispute.count()) === 0;
  const existing = new Map(
    (await prisma.dispute.findMany({ where: { caseNumber: { in: cases.map((c) => c.caseNumber) } } })).map((d) => [d.caseNumber, d]),
  );
  const matches = await findCharges(cases.filter((c) => !existing.get(c.caseNumber)?.chargeId));
  // A matched case follows its charge: a patient merged or moved to another clinic takes their disputes along.
  const linkedIds = [...existing.values()].map((d) => d.chargeId).filter((x): x is string => !!x);
  const linked = new Map(
    (linkedIds.length
      ? await prisma.charge.findMany({ where: { id: { in: linkedIds } }, select: { id: true, customerId: true, clinicId: true, customer: { select: { clinicId: true } } } })
      : []
    ).map((ch) => [ch.id, ch]),
  );

  for (const c of cases) {
    if (outOfTime()) {
      result.more = true;
      break;
    }
    const prev = existing.get(c.caseNumber);
    const m = prev?.chargeId ? null : matches.get(c.caseNumber) ?? null;
    const held = prev?.chargeId ? linked.get(prev.chargeId) : undefined;
    const fields = {
      orderNumber: c.orderNumber,
      last4: c.last4,
      cardBrand: c.cardBrand,
      amountCents: c.amountCents,
      reason: c.reason,
      status: c.status,
      cycle: c.cycle,
      transactionOn: c.transactionOn,
      receivedOn: c.receivedOn,
      lastSyncedAt: now,
      ...(m ? { chargeId: m.chargeId, customerId: m.customerId, clinicId: m.clinicId, fortisTransactionId: m.fortisTransactionId, matchedBy: m.matchedBy } : {}),
      ...(held ? { customerId: held.customerId, clinicId: held.clinicId ?? held.customer?.clinicId ?? null } : {}),
    };
    if (!prev) {
      try {
        const d = await prisma.dispute.create({
          data: { caseNumber: c.caseNumber, matchedBy: "none", ...fields, firstSeenAt: now, statusChangedAt: now, alertedAt: result.firstImport ? now : null },
        });
        result.created++;
        if (m) result.newlyMatched++;
        await logAudit({
          actorRole: "SYSTEM",
          clinicId: d.clinicId,
          action: "dispute.received",
          targetType: "Dispute",
          targetId: d.id,
          metadata: { caseNumber: c.caseNumber, status: c.status, reason: c.reason, cycle: c.cycle, amountCents: c.amountCents, chargeId: d.chargeId, matchedBy: d.matchedBy, firstImport: result.firstImport },
        });
      } catch (e) {
        // Another run made it first: the next run updates it.
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      }
      continue;
    }
    const statusChanged = prev.status !== c.status;
    await prisma.dispute.update({ where: { id: prev.id }, data: { ...fields, ...(statusChanged ? { statusChangedAt: now } : {}) } });
    if (m) result.newlyMatched++;
    if (statusChanged) {
      result.statusChanged++;
      await logAudit({
        actorRole: "SYSTEM",
        clinicId: m?.clinicId ?? prev.clinicId,
        action: "dispute.status_changed",
        targetType: "Dispute",
        targetId: prev.id,
        metadata: { caseNumber: c.caseNumber, from: prev.status, to: c.status, cycle: c.cycle },
      });
    }
  }

  // Billing, once per case, before its alert (billing-hold.ts): a new case
  // holds the plans on the disputed card; the first import's cases are
  // history and only block a card nothing active uses.
  const firstImportAt = await firstDisputeImportAt();
  const pendingBilling = await prisma.dispute.findMany({
    where: { billingAction: null, chargeId: { not: null } },
    select: { id: true, firstSeenAt: true, alertedAt: true, customerId: true, clinicId: true, caseNumber: true },
    orderBy: { firstSeenAt: "asc" },
    take: 200,
  });
  for (const d of pendingBilling) {
    if (outOfTime()) {
      result.more = true;
      break;
    }
    const historic = !!firstImportAt && d.firstSeenAt.getTime() === firstImportAt.getTime();
    const o = await applyDisputeBilling(d.id, { historic, now });
    if (o.action === "held" && d.alertedAt) {
      // Matched to its payment after its alert went out: say what was held now.
      const delivery = await post(`:pause_button: *Billing held* · case ${slackEscape(d.caseNumber)}\n${slackEscape(await planNow(d.customerId, d.id))}`);
      tally(result, delivery);
      await logAudit({ actorRole: "SYSTEM", clinicId: d.clinicId, action: "dispute.alert", targetType: "Dispute", targetId: d.id, metadata: { kind: "billing_held", caseNumber: d.caseNumber, ...deliveryMeta(delivery) } });
    }
    if (o.action === "held") result.billing.held++;
    else if (o.action === "nothing_to_hold") result.billing.nothingToHold++;
    else if (o.action === "historic") result.billing.historic++;
    else if (o.action === "historic_in_use") result.billing.historicInUse++;
    else if (o.action === "reversed") result.billing.reversed++;
  }

  // Alerts: each case once per status (alertedAt before the status's own time means not yet).
  const rows = await prisma.dispute.findMany({
    where: { caseNumber: { in: cases.map((c) => c.caseNumber) } },
    include: {
      clinic: { select: { name: true } },
      customer: { select: { firstName: true, lastName: true, implementor: { select: { name: true } } } },
    },
  });
  result.unmatched = rows.filter((r) => !r.chargeId).length;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "";
  const includePii = process.env.FAILED_PAYMENT_WEBHOOK_INCLUDE_PII === "true";

  if (result.firstImport && result.created) {
    const open = rows.filter((r) => r.status === "OPEN").length;
    const sales = new Set(rows.map((r) => r.orderNumber ?? r.caseNumber)).size;
    const base = appUrl.replace(/\/+$/, "");
    const delivery = await post(
      [
        `:clipboard: *RevOS now tracks card disputes from Fortis*`,
        `${rows.length} case${rows.length === 1 ? "" : "s"} on ${sales} payment${sales === 1 ? "" : "s"} so far, ${open} open. New cases and status changes post here.`,
        base ? `<${base}/admin/disputes|Admin → Disputes>` : "Admin → Disputes",
      ].join("\n"),
    );
    tally(result, delivery);
    await logAudit({ actorRole: "SYSTEM", action: "dispute.alert", targetType: "Dispute", targetId: "ALL", metadata: { kind: "first_import", cases: rows.length, open, ...deliveryMeta(delivery) } });
  }

  for (const r of rows) {
    if (r.alertedAt && r.alertedAt >= r.statusChangedAt) continue;
    if (outOfTime()) {
      result.more = true;
      break;
    }
    // Claim it first, so two runs never post the same alert.
    const claimed = await prisma.dispute.updateMany({ where: { id: r.id, alertedAt: r.alertedAt }, data: { alertedAt: now } });
    if (!claimed.count) continue;
    const kind = r.firstSeenAt.getTime() === r.statusChangedAt.getTime() ? ("new" as const) : ("status" as const);
    const previousStatus = kind === "status" ? await lastStatusBefore(r.id, r.status) : null;
    const alert: DisputeAlert = {
      kind,
      previousStatus,
      case: { amountCents: r.amountCents, reason: r.reason, status: r.status, cycle: r.cycle, transactionOn: r.transactionOn, receivedOn: r.receivedOn },
      clinicName: r.clinic?.name?.trim() ?? null,
      implementorName: r.customer?.implementor?.name ?? null,
      patientName: r.customer ? [r.customer.firstName, r.customer.lastName].filter(Boolean).join(" ") || null : null,
      customerId: r.customerId,
      plan: await planNow(r.customerId, r.id),
    };
    const delivery = await post(disputeSlackText(alert, { includePii, appUrl }));
    tally(result, delivery);
    // Refused: tried again on the next run. No destination: not retried (no burst of old cases when one is set up).
    if (delivery && !delivery.accepted) {
      await prisma.dispute.updateMany({ where: { id: r.id, alertedAt: now }, data: { alertedAt: r.alertedAt } });
    }
    await logAudit({
      actorRole: "SYSTEM",
      clinicId: r.clinicId,
      action: "dispute.alert",
      targetType: "Dispute",
      targetId: r.id,
      metadata: { kind, caseNumber: r.caseNumber, status: r.status, ...deliveryMeta(delivery) },
    });
  }
  return result;
}

function tally(result: DisputeSyncResult, delivery: AlertDelivery) {
  if (!delivery) result.alerts.noDestination++;
  else if (delivery.accepted) result.alerts.sent++;
  else result.alerts.refused++;
}

function deliveryMeta(delivery: AlertDelivery) {
  return delivery
    ? { channel: delivery.channel, status: delivery.status, accepted: delivery.accepted, ...(delivery.slackError ? { slackError: delivery.slackError } : {}) }
    : { channel: null, accepted: false, reason: "no_destination" };
}

/** The status a case had before this one, from its audit trail. */
async function lastStatusBefore(disputeId: string, current: string): Promise<string | null> {
  const row = await prisma.auditLog.findFirst({
    where: { action: "dispute.status_changed", targetType: "Dispute", targetId: disputeId },
    orderBy: { createdAt: "desc" },
    select: { metadata: true },
  });
  try {
    const m = row?.metadata ? (JSON.parse(row.metadata) as { from?: string; to?: string }) : null;
    return m?.to === current ? m.from ?? null : null;
  } catch {
    return null;
  }
}
