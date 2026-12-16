/**
 * One-time backfill (Dec 2026), run before LunarPay's client is removed:
 * give Charge rows from LunarPay days their Fortis transaction id.
 *
 * Refunds, hold captures / voids (`fortisTransactionOf`) and the payment scan
 * work on `Charge.fortisTransactionId`. Rows LunarPay recorded (webhook,
 * reconcilers, the old charge routes) usually carry only LunarPay's id in
 * `lunarpayChargeId`. LunarPay knows the Fortis transaction behind each one,
 * so while it still answers, ask it once and keep the answer:
 *
 *   1. LunarPay `GET /api/v1/charges/{id}` → `fortisTransactionId`.
 *      Installment fallback, when the charge has none: the patient's plans
 *      (RevOS rows with a `lunarpayScheduleId`), each read once with
 *      `GET /api/v1/payment-schedules/{id}`. Every `payments[]` item carries
 *      `transactionId`: LunarPay's own transaction id for that payment (its
 *      numeric Transaction id, as a string), the same id its
 *      `payment.succeeded` webhook sent as `transaction_id` and RevOS stored
 *      as `lunarpayChargeId`. The item whose `transactionId` equals the row's
 *      `lunarpayChargeId` exactly gives its `fortisTransactionId`.
 *   2. Fortis `GET /v1/transactions/{id}`, which must fit RevOS's row
 *      (`fortisMatches`): approved (or voided, for a row RevOS shows refunded
 *      / voided; auth-only exactly for an open hold), the same amount, made
 *      within 2 days of the row's `createdAt`, and on the same card (last
 *      four) whenever both sides know it. Many charges share an amount
 *      ($260.14), so amount alone isn't enough.
 *   3. Write it only where the row still has none (never overwrites), and
 *      only if no other row already has that Fortis id. Each write gets its
 *      own `fortis_backfill.write` audit row (charge id + Fortis id) and is
 *      listed in the answer, so a bad one can be found and undone exactly.
 *
 * Only numeric LunarPay ids are looked up: `failed:<id>` declines and
 * `recon:*` placeholders have no LunarPay charge behind them.
 *
 * Batches walk Charge ids in order (`cursor` = the last id of the previous
 * batch). A batch stops starting new rows after its time budget (~55 s) and
 * says where to resume. Running it again from the start is safe: rows already
 * written no longer match, and a row that failed a check is looked at again.
 */
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { lunarpay, LunarPayError, type LPPaymentSchedule } from "@/lib/lunarpay";
import { CAPTURED, FORTIS_ID, fortis, FortisError, STATUS_VOIDED, type FortisTransaction } from "@/lib/fortis";

/** Synthetic lunarpayChargeId prefixes: no LunarPay charge behind them. */
export const PLACEHOLDER_PREFIXES = ["failed:", "recon:"] as const;
const NUMERIC = /^\d+$/;
const DAY_MS = 86_400_000;
/** How far a Fortis transaction's time may be from the row's createdAt. */
export const MAX_DATE_GAP_MS = 2 * DAY_MS;
/** A batch starts no new row after this long (the workflow's request allows ~95 s). */
export const DEFAULT_BUDGET_MS = 55_000;

export type BackfillOutcome =
  | "written"
  | "would_write"
  | "not_numeric"
  | "no_fortis_id"
  | "lunarpay_not_found"
  | "lunarpay_error"
  | "bad_fortis_id"
  | "fortis_not_found"
  | "fortis_error"
  | "amount_mismatch"
  | "date_mismatch"
  | "card_mismatch"
  | "not_approved"
  | "status_mismatch"
  | "id_in_use"
  | "changed";

export type BackfillResult = {
  dryRun: boolean;
  /** Rows looked at in this batch. */
  scanned: number;
  counts: Partial<Record<BackfillOutcome, number>>;
  /** Rows not written, by id (ids only: no amounts, no patients). */
  problems: { chargeId: string; outcome: BackfillOutcome }[];
  /** Every write this batch made (empty on a dry run), to find or undo one exactly. */
  written: { chargeId: string; fortisTransactionId: string }[];
  /** Pass as `cursor` for the next batch; null when this was the last. */
  nextCursor: string | null;
  /** Candidate rows from the cursor on, before this batch. */
  remaining: number;
  /** "time": the batch stopped early on its time budget; nextCursor resumes it. */
  stoppedEarly: "time" | null;
};

/**
 * LunarPay or Fortis refused our credentials, isn't set up, or is rate
 * limiting us: every further row would fail the same way. `resumeCursor`
 * is where to start again (the last row finished before the stop), and
 * `partial` is what the batch did up to then (its writes are real).
 */
export class BackfillStopped extends Error {
  resumeCursor: string | null = null;
  partial: BackfillResult | null = null;
}

type Row = {
  id: string;
  clinicId: string | null;
  customerId: string;
  lunarpayChargeId: string | null;
  amountCents: number;
  status: string;
  createdAt: Date;
  paymentMethod: { lastDigits: string | null } | null;
};

/** The rows still to do: a LunarPay id, no Fortis id, not a decline. */
export function candidateWhere(cursor?: string | null) {
  return {
    fortisTransactionId: null,
    lunarpayChargeId: { not: null },
    status: { not: "failed" },
    NOT: PLACEHOLDER_PREFIXES.map((p) => ({ lunarpayChargeId: { startsWith: p } })),
    ...(cursor ? { id: { gt: cursor } } : {}),
  };
}

const lastFour = (s: string | null | undefined): string | null => {
  const d = String(s ?? "").replace(/\D/g, "");
  return d.length >= 4 ? d.slice(-4) : null;
};

/**
 * Does this Fortis transaction fit RevOS's row?
 *  - declined → not_approved; a refund transaction (111) → status_mismatch;
 *    voided (201) only for a row RevOS shows refunded / voided; otherwise an
 *    approved reason (1000, or 1001 auth completed), auth-only (102) exactly
 *    when RevOS shows an open hold;
 *  - the same amount (amount_mismatch);
 *  - made within 2 days of the row's createdAt; no time on it is a mismatch
 *    too (date_mismatch);
 *  - the same card last four, whenever Fortis and the row both know it
 *    (card_mismatch).
 */
export function fortisMatches(
  t: FortisTransaction,
  row: { amountCents: number; status: string; createdAt: Date; lastFour?: string | null },
): "ok" | "amount_mismatch" | "date_mismatch" | "card_mismatch" | "not_approved" | "status_mismatch" {
  const sc = t.status_code ?? t.status_id;
  const rc = t.reason_code_id;
  if (sc === 301 || (rc != null && rc >= 1500 && rc < 1800)) return "not_approved";
  if (sc === 111) return "status_mismatch";
  if (sc === STATUS_VOIDED) {
    if (row.status !== "refunded" && row.status !== "voided") return "status_mismatch";
  } else {
    if (!CAPTURED.has(rc ?? -1)) return "not_approved";
    const openHold = sc === 102 && rc !== 1001;
    if (openHold !== (row.status === "authorized")) return "status_mismatch";
  }
  const amount = t.transaction_amount ?? t.auth_amount;
  if (amount == null || Math.round(amount) !== row.amountCents) return "amount_mismatch";
  if (typeof t.created_ts !== "number" || !Number.isFinite(t.created_ts)) return "date_mismatch";
  if (Math.abs(t.created_ts * 1000 - row.createdAt.getTime()) > MAX_DATE_GAP_MS) return "date_mismatch";
  const theirs = lastFour(t.last_four);
  const ours = lastFour(row.lastFour);
  if (theirs && ours && theirs !== ours) return "card_mismatch";
  return "ok";
}

/** Statuses that mean every further call fails the same way: stop the batch. */
const stopStatus = (status: number) => status === 401 || status === 403 || status === 406 || status === 429 || status === 503;

/** The stop reason, with the status only: never the processor's own message. */
function stopped(who: "LunarPay" | "Fortis", status: number): BackfillStopped {
  const why = status === 429 ? "is rate limiting us" : status === 503 ? "isn't available or isn't configured" : "refused our credentials";
  return new BackfillStopped(`${who} ${why} (${status}). Nothing after the resume cursor was touched.`);
}

/** LunarPay's Fortis id for this charge, or an outcome saying why there isn't one. */
async function fortisIdAtLunarPay(
  row: Row & { lunarpayChargeId: string },
  schedules: Map<number, LPPaymentSchedule | null>,
): Promise<{ id: string } | { outcome: BackfillOutcome }> {
  let fromCharge: string | null | undefined;
  try {
    fromCharge = (await lunarpay.getCharge(row.lunarpayChargeId)).data?.fortisTransactionId;
  } catch (e) {
    if (e instanceof LunarPayError) {
      if (stopStatus(e.status)) throw stopped("LunarPay", e.status);
      if (e.status === 404) return { outcome: "lunarpay_not_found" };
    }
    return { outcome: "lunarpay_error" };
  }
  if (fromCharge) return { id: String(fromCharge) };

  // Installment fallback: the plan's payment whose transactionId (LunarPay's
  // charge id) is this row's lunarpayChargeId carries the Fortis id too.
  const plans = await prisma.paymentSchedule.findMany({
    where: { customerId: row.customerId, lunarpayScheduleId: { not: null } },
    select: { lunarpayScheduleId: true },
  });
  for (const { lunarpayScheduleId } of plans) {
    const lpId = lunarpayScheduleId!;
    if (!schedules.has(lpId)) {
      let plan: LPPaymentSchedule | null = null;
      try {
        plan = (await lunarpay.getSchedule(lpId)).data ?? null;
      } catch (e) {
        if (e instanceof LunarPayError && stopStatus(e.status)) throw stopped("LunarPay", e.status);
      }
      schedules.set(lpId, plan);
    }
    const hit = schedules.get(lpId)?.payments?.find((p) => p.transactionId != null && String(p.transactionId) === row.lunarpayChargeId);
    if (hit?.fortisTransactionId) return { id: String(hit.fortisTransactionId) };
  }
  return { outcome: "no_fortis_id" };
}

async function backfillOne(
  row: Row,
  opts: { dryRun: boolean; schedules: Map<number, LPPaymentSchedule | null> },
): Promise<{ outcome: BackfillOutcome; fortisTransactionId?: string }> {
  const lpId = row.lunarpayChargeId ?? "";
  if (!NUMERIC.test(lpId)) return { outcome: "not_numeric" };

  const found = await fortisIdAtLunarPay({ ...row, lunarpayChargeId: lpId }, opts.schedules);
  if ("outcome" in found) return { outcome: found.outcome };
  if (!FORTIS_ID.test(found.id)) return { outcome: "bad_fortis_id" };

  let t: FortisTransaction;
  try {
    t = await fortis.getTransaction(found.id);
  } catch (e) {
    if (e instanceof FortisError) {
      if (stopStatus(e.status)) throw stopped("Fortis", e.status);
      if (e.status === 404) return { outcome: "fortis_not_found" };
    }
    return { outcome: "fortis_error" };
  }
  if (!t || String(t.id) !== found.id) return { outcome: "fortis_not_found" };
  const match = fortisMatches(t, { ...row, lastFour: row.paymentMethod?.lastDigits ?? null });
  if (match !== "ok") return { outcome: match };

  const holder = await prisma.charge.findUnique({ where: { fortisTransactionId: found.id }, select: { id: true } });
  if (holder && holder.id !== row.id) return { outcome: "id_in_use" };
  if (opts.dryRun) return { outcome: "would_write", fortisTransactionId: found.id };

  // Never overwrite: only a row that still has no Fortis id is written.
  try {
    const w = await prisma.charge.updateMany({ where: { id: row.id, fortisTransactionId: null }, data: { fortisTransactionId: found.id } });
    return w.count === 1 ? { outcome: "written", fortisTransactionId: found.id } : { outcome: "changed" };
  } catch (e) {
    // Another row took the same Fortis id between the check and the write.
    if ((e as { code?: string })?.code === "P2002") return { outcome: "id_in_use" };
    throw e;
  }
}

/**
 * One batch: up to `limit` rows after `cursor`, starting no new row once
 * `budgetMs` has passed (then `stoppedEarly: "time"` and nextCursor resumes).
 * Throws BackfillStopped when LunarPay or Fortis refuses our credentials or
 * rate limits us (its resumeCursor says where to start again).
 */
export async function backfillFortisIds(opts: {
  dryRun: boolean;
  limit: number;
  cursor?: string | null;
  actor: { id: string | null; role: string };
  budgetMs?: number;
  now?: () => number;
}): Promise<BackfillResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const where = candidateWhere(opts.cursor);
  const [remaining, rows] = await Promise.all([
    prisma.charge.count({ where }),
    prisma.charge.findMany({
      where,
      select: {
        id: true,
        clinicId: true,
        customerId: true,
        lunarpayChargeId: true,
        amountCents: true,
        status: true,
        createdAt: true,
        paymentMethod: { select: { lastDigits: true } },
      },
      orderBy: { id: "asc" },
      take: opts.limit,
    }),
  ]);

  const result: BackfillResult = {
    dryRun: opts.dryRun,
    scanned: 0,
    counts: {},
    problems: [],
    written: [],
    nextCursor: rows.length === opts.limit ? rows[rows.length - 1].id : null,
    remaining,
    stoppedEarly: null,
  };
  const schedules = new Map<number, LPPaymentSchedule | null>();
  // Counts only: no charge ids, amounts or patients.
  const batchAudit = (stop: string | null) =>
    logAudit({
      actorId: opts.actor.id,
      actorRole: opts.actor.role,
      clinicId: null,
      action: opts.dryRun ? "fortis_backfill.batch.dry_run" : "fortis_backfill.batch",
      targetType: "Charge",
      targetId: "ALL",
      metadata: { scanned: result.scanned, remaining, counts: result.counts, last: result.nextCursor === null, stoppedEarly: result.stoppedEarly, stopped: stop },
    });

  let lastDone: string | null = opts.cursor ?? null;
  for (const row of rows) {
    if (result.scanned > 0 && now() - started >= budgetMs) {
      result.stoppedEarly = "time";
      result.nextCursor = lastDone;
      break;
    }
    let r: Awaited<ReturnType<typeof backfillOne>>;
    try {
      r = await backfillOne(row as Row, { dryRun: opts.dryRun, schedules });
    } catch (e) {
      if (e instanceof BackfillStopped) {
        e.resumeCursor = lastDone;
        e.partial = { ...result, nextCursor: lastDone };
        await batchAudit(e.message);
      }
      throw e;
    }
    result.scanned += 1;
    result.counts[r.outcome] = (result.counts[r.outcome] ?? 0) + 1;
    if (r.outcome === "written" && r.fortisTransactionId) {
      result.written.push({ chargeId: row.id, fortisTransactionId: r.fortisTransactionId });
      // One row per write: which charge got which Fortis id (no patient data).
      await logAudit({
        actorId: opts.actor.id,
        actorRole: opts.actor.role,
        clinicId: row.clinicId,
        action: "fortis_backfill.write",
        targetType: "Charge",
        targetId: row.id,
        metadata: { fortisTransactionId: r.fortisTransactionId },
      });
    } else if (r.outcome !== "would_write") {
      result.problems.push({ chargeId: row.id, outcome: r.outcome });
    }
    lastDone = row.id;
  }
  await batchAudit(null);
  return result;
}
