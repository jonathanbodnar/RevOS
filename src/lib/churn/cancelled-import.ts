/**
 * Import a program revenue workbook's Cancelled tab (one workbook per clinic)
 * as decided cancel requests, so the history comes along and the anomaly
 * queue can check it.
 *
 * The browser reads the file (the workbook never leaves the page) and sends
 * one normalized row per filled-in sheet row: the patient's name, the sale
 * date and down payment, the Reason, "In writing?" and Accounting columns.
 * Here each row is matched to a patient at the clinic (by name; the sale date
 * and amount break ties), to the plan that ended and to RevOS refunds.
 *
 *  - Preview first: the same report, nothing saved.
 *  - Safe to run again: each row has a key (clinic + name + sale date +
 *    reason); a known row only fills what the request is still missing.
 *  - Undo by batch: removes the rows an import created, unless they were
 *    changed since.
 *  - The match report lists sheet row numbers and what happened, never names.
 */
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import type { CancelReason, RefundDecision } from "./vocab";

export const MAX_IMPORT_ROWS = 2000;

export const CancelledRowSchema = z.strictObject({
  /** The row number in the sheet (1-based), for the match report. */
  row: z.number().int().min(1).max(100_000),
  name: z.string().trim().min(1).max(160),
  saleDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  downPaymentCents: z.number().int().min(0).max(10_000_000).nullable(),
  reason: z.string().max(120),
  writtenOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  accounting: z.string().max(120),
});
export type CancelledRow = z.infer<typeof CancelledRowSchema>;

/** The workbook's Reason column ("Push", "7-day clause", "Cancellation", "Never paid cash"). */
export function mapReason(raw: string): CancelReason {
  const t = raw.trim().toLowerCase();
  if (!t) return "other";
  if (/push/.test(t)) return "push";
  if (/7\s*-?\s*day|seven\s*-?\s*day/.test(t)) return "seven_day_clause";
  if (/never\s+paid|didn'?t\s+pay|no\s+payment|paid\s+cash/.test(t)) return "never_paid";
  if (/cancel/.test(t)) return "cancellation";
  return "other";
}

export type AccountingRead = "refunded" | "tbd" | "blank" | "other";
/** The workbook's Accounting column ("Refunded", "TBD" or blank). */
export function mapAccounting(raw: string): AccountingRead {
  const t = raw.trim().toLowerCase();
  if (!t) return "blank";
  if (/refund/.test(t) && !/no\s+refund|not\s+refund/.test(t)) return "refunded";
  if (/tbd|pending|\?|waiting/.test(t)) return "tbd";
  return "other";
}

/** "Jane  O'Doe-Smith " → "jane odoesmith" style key for matching names. */
export function nameKey(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The sheet name as first + last words ("Last, First" is turned around). */
function sheetName(raw: string): { first: string; last: string } {
  const comma = raw.indexOf(",");
  const ordered = comma > 0 ? `${raw.slice(comma + 1)} ${raw.slice(0, comma)}` : raw;
  const parts = nameKey(ordered).split(" ").filter(Boolean);
  return { first: parts[0] ?? "", last: parts.length > 1 ? parts[parts.length - 1] : "" };
}

export type PatientForMatch = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  charges: { createdAt: Date; amountCents: number }[];
};

/**
 * The patient a sheet row is about: the same first and last name (a last
 * initial matches too), and when several match, the one paid the down payment
 * within two days of the sale date.
 */
export function matchPatient(row: Pick<CancelledRow, "name" | "saleDay" | "downPaymentCents">, patients: PatientForMatch[]):
  | { ok: true; id: string }
  | { ok: false; why: "none" | "several" } {
  const want = sheetName(row.name);
  if (!want.first) return { ok: false, why: "none" };
  const firstMatches = patients.filter((p) => nameKey(p.firstName ?? "").split(" ")[0] === want.first);
  const exact = firstMatches.filter((p) => {
    const last = nameKey(p.lastName ?? "").replace(/ /g, "");
    return want.last && last === want.last.replace(/ /g, "");
  });
  let found = exact;
  if (!found.length && want.last.length === 1) {
    // Only an initial in the sheet ("Jane D" or "Jane D."): the last name
    // starts with it. A whole last name must match whole ("Smith" isn't "Smithson").
    found = firstMatches.filter((p) => nameKey(p.lastName ?? "").replace(/ /g, "").startsWith(want.last));
  }
  if (!found.length) return { ok: false, why: "none" };
  if (found.length === 1) return { ok: true, id: found[0].id };
  if (row.saleDay) {
    const sale = new Date(`${row.saleDay}T00:00:00Z`).getTime();
    const paidNear = found.filter((p) =>
      p.charges.some(
        (c) =>
          Math.abs(c.createdAt.getTime() - sale) <= 2 * 86_400_000 &&
          (row.downPaymentCents == null || c.amountCents === row.downPaymentCents),
      ),
    );
    if (paidNear.length === 1) return { ok: true, id: paidNear[0].id };
  }
  return { ok: false, why: "several" };
}

export function importKeyFor(clinicId: string, row: Pick<CancelledRow, "name" | "saleDay" | "reason">): string {
  const n = sheetName(row.name);
  const hash = crypto
    .createHash("sha256")
    .update(`${n.first} ${n.last}|${row.saleDay ?? ""}|${mapReason(row.reason)}`)
    .digest("hex")
    .slice(0, 24);
  return `${clinicId}:${hash}`;
}

export type ReportLine = {
  row: number;
  result: "created" | "updated" | "skipped" | "unmatched" | "ambiguous" | "needs_date";
  notes: string[];
};
export type ImportResult = {
  importId: string | null;
  rowsTotal: number;
  created: number;
  updated: number;
  skipped: number;
  unmatched: number;
  report: ReportLine[];
};

const day = (s: string | null) => (s ? new Date(`${s}T00:00:00Z`) : null);

/**
 * Preview (`commit: false`, nothing saved) or import the rows for one clinic.
 */
export async function importCancelledRows(input: {
  clinicId: string;
  fileName: string | null;
  rows: CancelledRow[];
  commit: boolean;
  actor: { id: string; role: string };
  now: Date;
}): Promise<ImportResult> {
  const { clinicId, rows, now } = input;
  const patients = await prisma.customer.findMany({
    where: { clinicId },
    select: { id: true, firstName: true, lastName: true },
  });
  const ids = patients.map((p) => p.id);
  const [charges, subs, schedules, existing] = await Promise.all([
    ids.length
      ? prisma.charge.findMany({
          where: { customerId: { in: ids }, status: { in: ["paid", "refunded", "pending"] } },
          select: { customerId: true, createdAt: true, amountCents: true, refundedCents: true },
        })
      : [],
    ids.length
      ? prisma.subscription.findMany({
          where: { customerId: { in: ids } },
          select: { id: true, customerId: true, status: true, cancelledAt: true },
        })
      : [],
    ids.length
      ? prisma.paymentSchedule.findMany({ where: { customerId: { in: ids }, status: "active" }, select: { customerId: true } })
      : [],
    prisma.cancellationRequest.findMany({
      where: { importKey: { in: rows.map((r) => importKeyFor(clinicId, r)) } },
      select: { id: true, importKey: true, writtenNoticeOn: true, refundDecision: true },
    }),
  ]);
  const chargesBy = new Map<string, typeof charges>();
  for (const c of charges) chargesBy.set(c.customerId, [...(chargesBy.get(c.customerId) ?? []), c]);
  const forMatch: PatientForMatch[] = patients.map((p) => ({ ...p, charges: chargesBy.get(p.id) ?? [] }));
  const existingByKey = new Map(existing.map((e) => [e.importKey!, e]));

  const batch = input.commit
    ? await prisma.cancellationImport.create({
        data: { clinicId, fileName: input.fileName?.slice(0, 200) ?? null, createdById: input.actor.id, rowsTotal: rows.length },
        select: { id: true },
      })
    : null;

  const result: ImportResult = { importId: batch?.id ?? null, rowsTotal: rows.length, created: 0, updated: 0, skipped: 0, unmatched: 0, report: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    const notes: string[] = [];
    const key = importKeyFor(clinicId, row);
    if (seen.has(key)) {
      result.skipped++;
      result.report.push({ row: row.row, result: "skipped", notes: ["Same patient, sale date and reason as an earlier row."] });
      continue;
    }
    seen.add(key);
    const match = matchPatient(row, forMatch);
    if (!match.ok) {
      result.unmatched++;
      result.report.push({
        row: row.row,
        result: match.why === "several" ? "ambiguous" : "unmatched",
        notes: [match.why === "several" ? "More than one patient at this clinic has this name." : "No patient at this clinic has this name."],
      });
      continue;
    }

    const paid = (chargesBy.get(match.id) ?? []).filter((c) => c.amountCents > 0);
    const refunded = paid.reduce((n, c) => n + c.refundedCents, 0);
    const paidTotal = paid.reduce((n, c) => n + c.amountCents, 0);
    const accounting = mapAccounting(row.accounting);
    let refundDecision: RefundDecision | null = null;
    let refundCents: number | null = null;
    if (accounting === "refunded") {
      if (refunded > 0 && refunded < paidTotal) {
        refundDecision = "partial";
        refundCents = refunded;
      } else {
        refundDecision = "full";
        if (!refunded) notes.push("Refunded in the sheet; no refund found in RevOS.");
      }
    } else if (accounting === "blank") {
      refundDecision = "none";
      if (refunded) notes.push(`RevOS shows refunds on this patient, but the sheet doesn't.`);
    } else {
      notes.push(accounting === "tbd" ? "Accounting says TBD: refund decision left open." : "Accounting text not recognized: refund decision left open.");
    }

    const patientSubs = subs.filter((s) => s.customerId === match.id);
    const ended = patientSubs
      .filter((s) => s.status === "cancelled" && s.cancelledAt)
      .sort((a, b) => b.cancelledAt!.getTime() - a.cancelledAt!.getTime())[0];
    if (patientSubs.some((s) => s.status === "active") || schedules.some((s) => s.customerId === match.id)) {
      notes.push("A plan is still active in RevOS.");
    }
    const written = day(row.writtenOn);
    const when = written ?? ended?.cancelledAt ?? day(row.saleDay);
    if (!when) {
      // Dating it today would count it as this month's churn.
      result.skipped++;
      result.report.push({
        row: row.row,
        result: "needs_date",
        notes: ["No Date or In writing? date, and no ended plan in RevOS. Add a date and import again."],
      });
      continue;
    }
    if (!written) notes.push("No written-notice date.");

    const prior = existingByKey.get(key);
    if (prior) {
      const fill = {
        ...(!prior.writtenNoticeOn && written ? { writtenNoticeOn: written } : {}),
        ...(!prior.refundDecision && refundDecision ? { refundDecision, refundCents } : {}),
      };
      if (!Object.keys(fill).length) {
        result.skipped++;
        result.report.push({ row: row.row, result: "skipped", notes: ["Already imported."] });
        continue;
      }
      if (input.commit) await prisma.cancellationRequest.update({ where: { id: prior.id }, data: fill });
      result.updated++;
      result.report.push({ row: row.row, result: "updated", notes: [`Filled in: ${Object.keys(fill).filter((k) => k !== "refundCents").join(", ")}.`, ...notes] });
      continue;
    }

    if (input.commit) {
      await prisma.cancellationRequest.create({
        data: {
          clinicId,
          customerId: match.id,
          reason: mapReason(row.reason),
          channel: "clinic",
          writtenNoticeOn: written,
          receivedAt: when,
          status: "closed",
          outcome: "cancelled",
          refundDecision,
          refundCents,
          cancelledPlans: ended ? [`subscription:${ended.id}`] : [],
          decidedById: input.actor.id,
          decidedAt: when,
          closedAt: when,
          source: "import",
          requestedById: input.actor.id,
          importId: batch!.id,
          importKey: key,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    result.created++;
    result.report.push({ row: row.row, result: "created", notes });
  }

  if (batch) {
    await prisma.cancellationImport.update({
      where: { id: batch.id },
      data: { created: result.created, updated: result.updated, skipped: result.skipped, unmatched: result.unmatched, report: result.report },
    });
    await logAudit({
      actorId: input.actor.id,
      actorRole: input.actor.role,
      clinicId,
      action: "cancel_request.import",
      targetType: "CancellationImport",
      targetId: batch.id,
      metadata: { rows: rows.length, created: result.created, updated: result.updated, skipped: result.skipped, unmatched: result.unmatched },
    });
  }
  return result;
}

/** Remove the requests an import created that nobody has changed since. */
export async function undoCancelledImport(
  importId: string,
  actor: { id: string; role: string },
  now: Date,
): Promise<{ ok: true; removed: number; kept: number } | { ok: false; status: number; error: string }> {
  const batch = await prisma.cancellationImport.findUnique({ where: { id: importId } });
  if (!batch) return { ok: false, status: 404, error: "Import not found." };
  if (batch.undoneAt) return { ok: false, status: 409, error: "This import was already undone." };
  const rows = await prisma.cancellationRequest.findMany({
    where: { importId },
    select: { id: true, createdAt: true, updatedAt: true },
  });
  const untouched = rows.filter((r) => r.updatedAt.getTime() - r.createdAt.getTime() < 1000).map((r) => r.id);
  if (untouched.length) await prisma.cancellationRequest.deleteMany({ where: { id: { in: untouched } } });
  await prisma.cancellationImport.update({ where: { id: importId }, data: { undoneAt: now } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: batch.clinicId,
    action: "cancel_request.import_undo",
    targetType: "CancellationImport",
    targetId: importId,
    metadata: { removed: untouched.length, kept: rows.length - untouched.length },
  });
  return { ok: true, removed: untouched.length, kept: rows.length - untouched.length };
}
