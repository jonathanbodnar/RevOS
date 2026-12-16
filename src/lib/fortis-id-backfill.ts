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
 *   1. LunarPay `GET /api/v1/charges/{id}` → `fortisTransactionId`; for an
 *      installment without one there, the plan's payment
 *      (`GET /api/v1/payment-schedules/{id}`, matched on `transactionId`).
 *   2. Fortis `GET /v1/transactions/{id}`: the same amount as RevOS's row, and
 *      approved (or voided, for a row RevOS shows refunded / voided; still
 *      auth-only for a hold RevOS shows authorized).
 *   3. Write it only where the row still has none (never overwrites), and
 *      only if no other row already has that Fortis id.
 *
 * Only numeric LunarPay ids are looked up: `failed:<id>` declines and
 * `recon:*` placeholders have no LunarPay charge behind them.
 *
 * Batches walk Charge ids in order (`cursor` = the last id of the previous
 * batch). Running it again from the start is safe: rows already written no
 * longer match, and a row that failed a check is looked at again.
 */
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { lunarpay, LunarPayError, type LPPaymentSchedule } from "@/lib/lunarpay";
import { CAPTURED, FORTIS_ID, fortis, FortisError, STATUS_VOIDED, type FortisTransaction } from "@/lib/fortis";

/** Synthetic lunarpayChargeId prefixes: no LunarPay charge behind them. */
export const PLACEHOLDER_PREFIXES = ["failed:", "recon:"] as const;
const NUMERIC = /^\d+$/;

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
  | "not_approved"
  | "status_mismatch"
  | "id_in_use"
  | "changed";

export type BackfillResult = {
  dryRun: boolean;
  scanned: number;
  counts: Partial<Record<BackfillOutcome, number>>;
  /** Rows not written, by id (ids only: no amounts, no patients). */
  problems: { chargeId: string; outcome: BackfillOutcome }[];
  /** Pass as `cursor` for the next batch; null when this was the last. */
  nextCursor: string | null;
  /** Candidate rows from the cursor on, before this batch. */
  remaining: number;
};

/** LunarPay or Fortis refused our credentials / isn't set up: every row would fail the same way. */
export class BackfillStopped extends Error {}

type Row = { id: string; customerId: string; lunarpayChargeId: string | null; amountCents: number; status: string };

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

/**
 * Does this Fortis transaction fit RevOS's row? Same amount, and:
 * declined → not_approved; a refund transaction (111) → status_mismatch;
 * voided (201) only for a row RevOS shows refunded / voided; otherwise an
 * approved reason (1000, or 1001 auth completed), auth-only (102) exactly when
 * RevOS shows an open hold.
 */
export function fortisMatches(t: FortisTransaction, row: { amountCents: number; status: string }): "ok" | "amount_mismatch" | "not_approved" | "status_mismatch" {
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
  return "ok";
}

const configError = (status: number) => status === 401 || status === 403 || status === 406 || status === 503;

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
      if (configError(e.status)) throw new BackfillStopped(`LunarPay refused the request (${e.status}: ${e.message}).`);
      if (e.status === 404) return { outcome: "lunarpay_not_found" };
    }
    return { outcome: "lunarpay_error" };
  }
  if (fromCharge) return { id: String(fromCharge) };

  // An installment: LunarPay also keeps the Fortis id on the plan's payment.
  const plans = await prisma.paymentSchedule.findMany({
    where: { customerId: row.customerId, lunarpayScheduleId: { not: null } },
    select: { lunarpayScheduleId: true },
  });
  for (const { lunarpayScheduleId } of plans) {
    const lpId = lunarpayScheduleId!;
    if (!schedules.has(lpId)) {
      const plan = await lunarpay
        .getSchedule(lpId)
        .then((r) => r.data ?? null)
        .catch((e) => {
          if (e instanceof LunarPayError && configError(e.status)) throw new BackfillStopped(`LunarPay refused the request (${e.status}: ${e.message}).`);
          return null;
        });
      schedules.set(lpId, plan);
    }
    const hit = schedules.get(lpId)?.payments?.find((p) => p.transactionId != null && String(p.transactionId) === row.lunarpayChargeId);
    if (hit?.fortisTransactionId) return { id: String(hit.fortisTransactionId) };
  }
  return { outcome: "no_fortis_id" };
}

async function backfillOne(row: Row, opts: { dryRun: boolean; schedules: Map<number, LPPaymentSchedule | null> }): Promise<BackfillOutcome> {
  const lpId = row.lunarpayChargeId ?? "";
  if (!NUMERIC.test(lpId)) return "not_numeric";

  const found = await fortisIdAtLunarPay({ ...row, lunarpayChargeId: lpId }, opts.schedules);
  if ("outcome" in found) return found.outcome;
  if (!FORTIS_ID.test(found.id)) return "bad_fortis_id";

  let t: FortisTransaction;
  try {
    t = await fortis.getTransaction(found.id);
  } catch (e) {
    if (e instanceof FortisError) {
      if (configError(e.status)) throw new BackfillStopped(`Fortis refused the request (${e.status}: ${e.message}).`);
      if (e.status === 404) return "fortis_not_found";
    }
    return "fortis_error";
  }
  if (!t || String(t.id) !== found.id) return "fortis_not_found";
  const match = fortisMatches(t, row);
  if (match !== "ok") return match;

  const holder = await prisma.charge.findUnique({ where: { fortisTransactionId: found.id }, select: { id: true } });
  if (holder && holder.id !== row.id) return "id_in_use";
  if (opts.dryRun) return "would_write";

  // Never overwrite: only a row that still has no Fortis id is written.
  try {
    const w = await prisma.charge.updateMany({ where: { id: row.id, fortisTransactionId: null }, data: { fortisTransactionId: found.id } });
    return w.count === 1 ? "written" : "changed";
  } catch (e) {
    // Another row took the same Fortis id between the check and the write.
    if ((e as { code?: string })?.code === "P2002") return "id_in_use";
    throw e;
  }
}

/**
 * One batch: up to `limit` rows after `cursor`. Throws BackfillStopped when
 * LunarPay or Fortis refuses our credentials (nothing after that row is
 * touched; run the same cursor again once it's fixed).
 */
export async function backfillFortisIds(opts: { dryRun: boolean; limit: number; cursor?: string | null; actor: { id: string | null; role: string } }): Promise<BackfillResult> {
  const where = candidateWhere(opts.cursor);
  const [remaining, rows] = await Promise.all([
    prisma.charge.count({ where }),
    prisma.charge.findMany({
      where,
      select: { id: true, customerId: true, lunarpayChargeId: true, amountCents: true, status: true },
      orderBy: { id: "asc" },
      take: opts.limit,
    }),
  ]);

  const result: BackfillResult = {
    dryRun: opts.dryRun,
    scanned: rows.length,
    counts: {},
    problems: [],
    nextCursor: rows.length === opts.limit ? rows[rows.length - 1].id : null,
    remaining,
  };
  const schedules = new Map<number, LPPaymentSchedule | null>();
  // Counts only: no charge ids, amounts or patients.
  const audit = (stopped: string | null) =>
    logAudit({
      actorId: opts.actor.id,
      actorRole: opts.actor.role,
      clinicId: null,
      action: opts.dryRun ? "fortis_backfill.batch.dry_run" : "fortis_backfill.batch",
      targetType: "Charge",
      targetId: "ALL",
      metadata: { scanned: result.scanned, remaining, counts: result.counts, last: result.nextCursor === null, stopped },
    });
  for (const row of rows) {
    let outcome: BackfillOutcome;
    try {
      outcome = await backfillOne(row, { dryRun: opts.dryRun, schedules });
    } catch (e) {
      if (e instanceof BackfillStopped) await audit(e.message);
      throw e;
    }
    result.counts[outcome] = (result.counts[outcome] ?? 0) + 1;
    if (outcome !== "written" && outcome !== "would_write") result.problems.push({ chargeId: row.id, outcome });
  }
  await audit(null);
  return result;
}
