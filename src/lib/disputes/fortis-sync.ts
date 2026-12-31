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
 * The first import posts one summary instead of an alert per old case (see
 * `isFirstImport`). A case's number on its sale counts the stored cases too,
 * and a field Fortis leaves out keeps what was stored.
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
import { applyDisputeBilling, CLAIMED, stillBillingFor } from "./billing-hold";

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
  /** Null when Fortis left it out (a stored case keeps what it had). */
  amountCents: number | null;
  reason: string | null;
  /** Upper case; null when Fortis left it out (a stored case keeps what it had). */
  status: string | null;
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
      amountCents: r.transaction_amount == null || !Number.isFinite(Number(r.transaction_amount)) ? null : Math.round(Number(r.transaction_amount)),
      reason: text(r.reason),
      status: text(r.status)?.toUpperCase() ?? null,
      transactionOn: day(r.transaction_date_ts),
      receivedOn: day(r.date_received_ts),
      cycle: 1,
    });
  }
  return numberCycles(cases, []);
}

type StoredCase = { caseNumber: string; orderNumber: string | null; receivedOn: Date | null; cycle: number };
const receivedTime = (d: Date | null) => d?.getTime() ?? Number.MAX_SAFE_INTEGER;

/**
 * Numbers the cases on each sale by when they arrived (then case number),
 * counting the cases already stored for that sale too, so a pre-arbitration
 * stays the 2nd case even once the report stops listing the 1st. A stored
 * case's number never goes down.
 */
export function numberCycles(cases: DisputeCase[], stored: StoredCase[]): DisputeCase[] {
  const storedCycle = new Map(stored.map((d) => [d.caseNumber, d.cycle]));
  const bySale = new Map<string, StoredCase[]>();
  const add = (c: StoredCase) => c.orderNumber && bySale.set(c.orderNumber, [...(bySale.get(c.orderNumber) ?? []), c]);
  const inReport = new Set(cases.map((c) => c.caseNumber));
  for (const c of cases) add(c);
  for (const d of stored) if (!inReport.has(d.caseNumber)) add(d);
  const place = new Map<string, number>();
  for (const group of bySale.values()) {
    group
      .sort((a, b) => receivedTime(a.receivedOn) - receivedTime(b.receivedOn) || a.caseNumber.localeCompare(b.caseNumber))
      .forEach((c, i) => place.set(c.caseNumber, i + 1));
  }
  for (const c of cases) c.cycle = Math.max(place.get(c.caseNumber) ?? 1, storedCycle.get(c.caseNumber) ?? 1);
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
    if (!c.last4 || !c.transactionOn || !c.amountCents || c.amountCents <= 0) continue;
    const fits = await prisma.charge.findMany({
      where: {
        amountCents: c.amountCents,
        status: { in: ["paid", "refunded"] },
        createdAt: { gte: new Date(c.transactionOn.getTime() - MATCH_WINDOW_DAYS * DAY_MS), lte: new Date(c.transactionOn.getTime() + (MATCH_WINDOW_DAYS + 1) * DAY_MS) },
        paymentMethod: { lastDigits: c.last4 },
        // A charge already tied to another Fortis sale isn't this one.
        ...(sales.length ? { OR: [{ fortisTransactionId: null }, { fortisTransactionId: { in: sales.map((t) => t.id) } }] } : {}),
      },
      select: { id: true, customerId: true, clinicId: true, fortisTransactionId: true, customer: { select: { clinicId: true } } },
      // Two are enough to know it isn't exactly one.
      take: 2,
    });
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
  case: { amountCents: number; reason: string | null; status: string; cycle: number; transactionOn: Date | null; receivedOn: Date | null };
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

/** Writes and alerts always get at least this long, however slow Fortis was to read. */
const MIN_WRITE_MS = 15_000;
/** A first import that stopped part way is finished as one (still one summary) within this long: past the next 6-hourly run. */
const FIRST_IMPORT_GRACE_MS = 7 * 60 * 60 * 1000;

/**
 * Whether this run is the first import: no summary posted yet, and either no
 * cases stored or only ones a first import started within the last 7 hours (it
 * stopped part way, and the workflow or the next 6-hourly run ran it again).
 */
async function isFirstImport(now: Date): Promise<boolean> {
  const summary = await prisma.auditLog.findFirst({ where: { action: "dispute.alert", targetType: "Dispute", targetId: "ALL" }, select: { id: true } });
  if (summary) return false;
  const earliest = await prisma.dispute.findFirst({ orderBy: { firstSeenAt: "asc" }, select: { firstSeenAt: true } });
  return !earliest || now.getTime() - earliest.firstSeenAt.getTime() < FIRST_IMPORT_GRACE_MS;
}

/** One sync of Fortis's chargeback report into RevOS (see the header). */
export async function syncDisputes(now = new Date(), opts: { budgetMs?: number } = {}): Promise<DisputeSyncResult> {
  if (!fortisConfigured()) throw new Error("Fortis isn't configured.");
  const started = Date.now();
  const budget = opts.budgetMs ?? DISPUTE_SYNC_BUDGET_MS;
  // Set once Fortis has been read: the writes get what's left of the budget, and never less than MIN_WRITE_MS.
  let writesFrom = started;
  let writeBudget = budget;
  const outOfTime = () => Date.now() - writesFrom > writeBudget;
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
  result.firstImport = await isFirstImport(now);
  const existing = new Map(
    (await prisma.dispute.findMany({ where: { caseNumber: { in: cases.map((c) => c.caseNumber) } } })).map((d) => [d.caseNumber, d]),
  );
  const orders = [...new Set(cases.map((c) => c.orderNumber).filter((o): o is string => !!o))];
  numberCycles(
    cases,
    orders.length
      ? await prisma.dispute.findMany({ where: { orderNumber: { in: orders } }, select: { caseNumber: true, orderNumber: true, receivedOn: true, cycle: true } })
      : [],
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

  writesFrom = Date.now();
  writeBudget = Math.max(MIN_WRITE_MS, budget - (writesFrom - started));
  for (const c of cases) {
    // The first import writes every case in one go (it's what makes the one summary hold).
    if (!result.firstImport && outOfTime()) {
      result.more = true;
      break;
    }
    const prev = existing.get(c.caseNumber);
    const m = prev?.chargeId ? null : matches.get(c.caseNumber) ?? null;
    const held = prev?.chargeId ? linked.get(prev.chargeId) : undefined;
    // Whatever Fortis left out this time keeps what was stored.
    const status = c.status ?? prev?.status ?? "UNKNOWN";
    const fields = {
      orderNumber: c.orderNumber ?? prev?.orderNumber ?? null,
      last4: c.last4 ?? prev?.last4 ?? null,
      cardBrand: c.cardBrand ?? prev?.cardBrand ?? null,
      amountCents: c.amountCents ?? prev?.amountCents ?? 0,
      reason: c.reason ?? prev?.reason ?? null,
      status,
      cycle: c.cycle,
      transactionOn: c.transactionOn ?? prev?.transactionOn ?? null,
      receivedOn: c.receivedOn ?? prev?.receivedOn ?? null,
      lastSyncedAt: now,
      ...(m ? { chargeId: m.chargeId, customerId: m.customerId, clinicId: m.clinicId, fortisTransactionId: m.fortisTransactionId, matchedBy: m.matchedBy } : {}),
      ...(held ? { customerId: held.customerId, clinicId: held.clinicId ?? held.customer?.clinicId ?? null } : {}),
    };
    if (!prev) {
      try {
        const d = await prisma.dispute.create({
          data: { caseNumber: c.caseNumber, matchedBy: "none", ...fields, firstSeenAt: now, statusChangedAt: now, alertedAt: result.firstImport ? now : null, firstImport: result.firstImport },
        });
        result.created++;
        if (m) result.newlyMatched++;
        await logAudit({
          actorRole: "SYSTEM",
          clinicId: d.clinicId,
          action: "dispute.received",
          targetType: "Dispute",
          targetId: d.id,
          metadata: { caseNumber: c.caseNumber, status, reason: d.reason, cycle: c.cycle, amountCents: d.amountCents, chargeId: d.chargeId, matchedBy: d.matchedBy, firstImport: result.firstImport },
        });
      } catch (e) {
        // Another run made it first: the next run updates it.
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      }
      continue;
    }
    const statusChanged = prev.status !== status;
    if (statusChanged) {
      // The new status and its audit row together: the money's history is read
      // from these rows (payouts/sources.ts), so one never lands without the other.
      await prisma.$transaction(async (tx) => {
        await tx.dispute.update({ where: { id: prev.id }, data: { ...fields, statusChangedAt: now } });
        await tx.auditLog.create({
          data: {
            actorId: null,
            actorRole: "SYSTEM",
            clinicId: m?.clinicId ?? prev.clinicId,
            action: "dispute.status_changed",
            targetType: "Dispute",
            targetId: prev.id,
            metadata: JSON.stringify({ caseNumber: c.caseNumber, from: prev.status, to: status, cycle: c.cycle }),
          },
        });
      });
      result.statusChanged++;
    } else {
      await prisma.dispute.update({ where: { id: prev.id }, data: fields });
    }
    if (m) result.newlyMatched++;
  }

  // Billing, once per case, before its alert (billing-hold.ts): a new case
  // holds the plans on the disputed card; the first import's cases are
  // history and only block a card nothing active uses.
  const pendingBilling = await prisma.dispute.findMany({
    // Not done yet, or claimed by a run that never finished (applyDisputeBilling claims it first).
    where: { chargeId: { not: null }, OR: [{ billingAction: null }, { billingAction: CLAIMED, billingActionAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) } }] },
    select: { id: true, firstImport: true, alertedAt: true, customerId: true, clinicId: true, caseNumber: true },
    orderBy: { firstSeenAt: "asc" },
    take: 200,
  });
  for (const d of pendingBilling) {
    if (outOfTime()) {
      result.more = true;
      break;
    }
    const o = await applyDisputeBilling(d.id, { historic: d.firstImport, now });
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
  // Old cases whose card still pays an active plan: RevOS left those cards alone. One line says so.
  if (result.billing.historicInUse) {
    const n = result.billing.historicInUse;
    const base = (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/+$/, "");
    const delivery = await post(
      `:warning: ${n} older dispute${n === 1 ? "" : "s"} from before RevOS held billing ${n === 1 ? "is on a card that's" : "are on cards that are"} still billing an active plan. RevOS didn't block ${n === 1 ? "it" : "them"}: decide on ${base ? `<${base}/admin/disputes|Admin → Disputes>` : "Admin → Disputes"}.`,
    );
    tally(result, delivery);
    await logAudit({ actorRole: "SYSTEM", action: "dispute.alert", targetType: "Dispute", targetId: "HISTORIC_IN_USE", metadata: { kind: "historic_in_use", cases: n, ...deliveryMeta(delivery) } });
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

  if (result.firstImport && rows.length) {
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
    // Claim it first, so two runs never post the same alert (never earlier than
    // the status's own time, which a run that started later may have set).
    const claimAt = new Date(Math.max(now.getTime(), r.statusChangedAt.getTime()));
    const claimed = await prisma.dispute.updateMany({ where: { id: r.id, alertedAt: r.alertedAt }, data: { alertedAt: claimAt } });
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
      await prisma.dispute.updateMany({ where: { id: r.id, alertedAt: claimAt }, data: { alertedAt: r.alertedAt } });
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
