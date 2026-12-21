/**
 * Server side of the past-records importers (src/lib/schedule/sheet-import.ts
 * has the columns and row shapes): Consults Booked, Daily Flash history and
 * clinic notes exports, for one clinic at a time.
 *
 * Every import runs twice: a preview (nothing saved) and the import itself,
 * through the same code. Re-importing the same sheet adds only what's new:
 *  - consults: one booking per lead per clinic-local day;
 *  - flash history: one report per implementor per day (a report already in
 *    RevOS, typed or imported, is never touched);
 *  - notes: one per patient, date and text.
 * Each import can be undone as a batch (undoSheetImport). The match report
 * stores row numbers, reason codes and ids, never names, phones or notes.
 */
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { encryptField } from "../encryption";
import { normalizePhone } from "../phone";
import { loadRules } from "../call-center/access";
import { addDays, dayInTz, zonedTimeToUtc, type Day } from "../call-center/time";
import { cleanFirstName, cleanInitial, type FlashMethod, type FlashStatus } from "../flash/report";
import { CRM_PROVIDERS } from "../crm/types";
import {
  ConsultRowSchema,
  FlashHistoryRowSchema,
  MAX_SHEET_ROWS,
  NoteRowSchema,
  SHEET_KINDS,
  type ConsultRow,
  type FlashHistoryRow,
  type NoteRow,
  type SheetKind,
} from "./sheet-import";
import { matchClinic, matchPerson, normKey, type Person } from "./team";

export type ReportItem = { row: number; code: string; detail?: string; id?: string };

export type SheetImportResult = {
  importId: string | null;
  rowsTotal: number;
  created: number;
  skipped: number;
  flagged: number;
  report: ReportItem[];
  /** Flash history: close ratio per implementor in this file. */
  closeRatios?: { implementor: string; consults: number; sold: number; ratio: number | null }[];
};

const MAX_REPORT_ITEMS = 1000;

export const SheetImportBodySchema = z.strictObject({
  kind: z.enum(SHEET_KINDS),
  fileName: z.string().trim().min(1).max(200),
  dryRun: z.boolean(),
  /** Rows as normalized in the browser; each is checked again here. */
  rows: z.array(z.unknown()).max(MAX_SHEET_ROWS),
  /** Rows the browser couldn't use (row numbers and codes only). */
  problems: z
    .array(z.strictObject({ row: z.number().int().min(1).max(1_000_000), code: z.string().regex(/^[a-z_]{1,40}$/) }))
    .max(MAX_SHEET_ROWS)
    .default([]),
  /** clinic_notes: which CRM the export came from. */
  source: z.enum(CRM_PROVIDERS).optional(),
});
export type SheetImportBody = z.infer<typeof SheetImportBodySchema>;

type Actor = { id: string; role: string };
type Ctx = { clinicId: string; clinicName: string; tz: string; dryRun: boolean; actor: Actor; fileName: string };

function parseRows<T>(schema: z.ZodType<T>, rows: unknown[], report: ReportItem[]): T[] {
  const out: T[] = [];
  rows.forEach((r, i) => {
    const p = schema.safeParse(r);
    if (p.success) out.push(p.data);
    else {
      const row = r && typeof r === "object" && typeof (r as { row?: unknown }).row === "number" ? (r as { row: number }).row : i + 1;
      report.push({ row, code: "bad_row" });
    }
  });
  return out;
}

/** Rows whose clinic column names a different clinic are skipped. */
async function clinicFilter(clinicId: string): Promise<(text: string | null) => boolean> {
  const clinics = await prisma.clinic.findMany({ select: { id: true, name: true } });
  const cache = new Map<string, boolean>();
  return (text) => {
    if (!text) return true;
    const k = normKey(text);
    if (!cache.has(k)) {
      const m = matchClinic(text, clinics);
      cache.set(k, !m || m.id === clinicId);
    }
    return cache.get(k)!;
  };
}

type CustomerLite = { id: string; phone: string | null; email: string | null; firstName: string | null; lastName: string | null };

async function clinicCustomers(clinicId: string): Promise<CustomerLite[]> {
  return prisma.customer.findMany({
    where: { clinicId },
    select: { id: true, phone: true, email: true, firstName: true, lastName: true },
    take: 50_000,
  });
}

/** Unique-only lookups: a key two patients share finds nobody. */
function uniqueIndex<T>(items: T[], key: (t: T) => string | null): Map<string, T | null> {
  const m = new Map<string, T | null>();
  for (const it of items) {
    const k = key(it);
    if (!k) continue;
    m.set(k, m.has(k) ? null : it);
  }
  return m;
}

// ── Consults Booked ──────────────────────────────────────────────────────────

async function importConsults(ctx: Ctx, rows: ConsultRow[], report: ReportItem[]): Promise<SheetImportResult> {
  const keep = await clinicFilter(ctx.clinicId);
  const mine = rows.filter((r) => {
    if (keep(r.clinic)) return true;
    report.push({ row: r.row, code: "other_clinic" });
    return false;
  });
  const phones = Array.from(new Set(mine.map((r) => r.phone).filter((x): x is string => !!x)));
  const emails = Array.from(new Set(mine.map((r) => r.email?.toLowerCase()).filter((x): x is string => !!x)));
  const leads = await prisma.lead.findMany({
    where: { clinicId: ctx.clinicId, OR: [{ phone: { in: phones } }, ...(emails.length ? [{ email: { in: emails, mode: "insensitive" as const } }] : [])] },
    select: { id: true, phone: true, email: true },
  });
  const byPhone = new Map(leads.map((l) => [l.phone, l.id]));
  const byEmail = uniqueIndex(leads, (l) => l.email?.toLowerCase() ?? null);

  const callers = await prisma.user.findMany({
    where: { role: { in: ["CALL_AGENT", "SUPER_ADMIN"] }, name: { not: null } },
    select: { id: true, name: true },
  });
  const people: Person[] = callers.map((u) => ({ key: `u:${u.id}`, name: (u.name ?? "").trim(), userId: u.id, implementorId: null }));

  type Draft = { row: number; leadId: string; apptAt: Date; day: Day; bookedById: string | null; bookedByName: string | null; bookedAt: Date };
  const drafts: Draft[] = [];
  for (const r of mine) {
    const leadId = (r.phone && byPhone.get(r.phone)) || (r.email && byEmail.get(r.email.toLowerCase())?.id) || null;
    if (!leadId) {
      report.push({ row: r.row, code: "no_lead" });
      continue;
    }
    const apptAt = zonedTimeToUtc(`${r.apptDay}T${r.apptTime ?? "12:00"}`, ctx.tz);
    if (!apptAt) {
      report.push({ row: r.row, code: "bad_date" });
      continue;
    }
    const bookedAt = (r.bookedAt && zonedTimeToUtc(r.bookedAt.length > 10 ? r.bookedAt : `${r.bookedAt}T12:00`, ctx.tz)) || apptAt;
    const who = r.bookedBy ? matchPerson(r.bookedBy, people) : null;
    drafts.push({ row: r.row, leadId, apptAt, day: r.apptDay, bookedById: who?.userId ?? null, bookedByName: r.bookedBy, bookedAt });
  }

  // One booking per lead per day: anything already there (from the desk or an earlier import) is skipped.
  const existing = drafts.length
    ? await prisma.consultBooking.findMany({
        where: { clinicId: ctx.clinicId, leadId: { in: Array.from(new Set(drafts.map((d) => d.leadId))) } },
        select: { leadId: true, apptAt: true },
      })
    : [];
  const have = new Set(existing.map((b) => `${b.leadId}|${dayInTz(b.apptAt, ctx.tz)}`));
  const fresh: Draft[] = [];
  for (const d of drafts) {
    const k = `${d.leadId}|${d.day}`;
    if (have.has(k)) {
      report.push({ row: d.row, code: "already_there" });
      continue;
    }
    have.add(k);
    fresh.push(d);
  }

  const flagged = report.filter((x) => x.code === "no_lead").length;
  const skipped = report.length - flagged;
  if (ctx.dryRun) return { importId: null, rowsTotal: rows.length, created: fresh.length, skipped, flagged, report };

  const imp = await createImport(ctx, "consults_booked", rows.length, fresh.length, skipped, flagged, report);
  if (fresh.length) {
    await prisma.consultBooking.createMany({
      data: fresh.map((d) => ({
        clinicId: ctx.clinicId,
        leadId: d.leadId,
        apptAt: d.apptAt,
        source: "sheet",
        bookedById: d.bookedById,
        bookedByName: d.bookedByName,
        bookedAt: d.bookedAt,
        crmProvider: null,
        // Past bookings were typed into the CRM by hand at the time.
        crmStatus: "not_needed",
        importId: imp,
        // One per lead per day, even if the same sheet is imported twice at once.
        importKey: `${ctx.clinicId}|${d.leadId}|${d.day}`,
      })),
      skipDuplicates: true,
    });
  }
  return { importId: imp, rowsTotal: rows.length, created: fresh.length, skipped, flagged, report };
}

// ── Daily Flash history ──────────────────────────────────────────────────────

const RENEWAL = /subscription renewal/i;

async function importFlash(ctx: Ctx, rows: FlashHistoryRow[], report: ReportItem[]): Promise<SheetImportResult> {
  const keep = await clinicFilter(ctx.clinicId);
  // Only days that are over: today's report is still being filled in on /flash.
  const today = dayInTz(new Date(), ctx.tz);
  const mine = rows.filter((r) => {
    if (!keep(r.clinic)) {
      report.push({ row: r.row, code: "other_clinic" });
      return false;
    }
    if (r.day >= today) {
      report.push({ row: r.row, code: "future_day" });
      return false;
    }
    return true;
  });

  const logins = await prisma.user.findMany({
    // Not a flash link's sign-in-less login: it shares the implementor's name.
    where: { role: "IMPLEMENTOR", name: { not: null }, NOT: { email: { endsWith: "@revosportal.invalid" } } },
    select: { id: true, name: true, implementorId: true },
  });
  const people: Person[] = logins.map((u) => ({ key: `u:${u.id}`, name: (u.name ?? "").trim(), userId: u.id, implementorId: u.implementorId }));

  // Group the rows into one report per implementor per day.
  type Group = { day: Day; person: Person; rows: FlashHistoryRow[] };
  const groups = new Map<string, Group>();
  for (const r of mine) {
    const person = matchPerson(r.implementor, people);
    if (!person) {
      report.push({ row: r.row, code: "no_login", detail: r.implementor.slice(0, 60) });
      continue;
    }
    const k = `${r.day}|${person.key}`;
    const g = groups.get(k) ?? { day: r.day, person, rows: [] };
    g.rows.push(r);
    groups.set(k, g);
  }

  const days = Array.from(new Set(Array.from(groups.values()).map((g) => g.day)));
  const existing = days.length
    ? await prisma.flashReport.findMany({ where: { clinicId: ctx.clinicId, day: { in: days } }, select: { day: true, userId: true } })
    : [];
  const have = new Set(existing.map((e) => `${e.day}|u:${e.userId}`));

  // Sales are matched to patients by first name + last initial, then to a payment near the day.
  const customers = await clinicCustomers(ctx.clinicId);
  const byNameKey = uniqueIndex(customers, (c) =>
    c.firstName && c.lastName ? `${normKey(c.firstName)}|${cleanInitial(c.lastName).toLowerCase()}` : null,
  );

  type ConsultDraft = {
    firstName: string;
    lastInitial: string;
    time: string | null;
    status: FlashStatus;
    downPaymentCents: number | null;
    downPaymentDay: string | null;
    method: FlashMethod | null;
    methodOther: string | null;
    rpaFiled: boolean;
    customerId: string | null;
    row: number;
  };
  const plans: { group: Group; consults: ConsultDraft[] }[] = [];
  const saleChecks: { row: number; customerId: string; day: Day; outside: boolean }[] = [];
  for (const [k, g] of groups) {
    if (have.has(k)) {
      for (const r of g.rows) report.push({ row: r.row, code: "already_in_revos" });
      continue;
    }
    const consults: ConsultDraft[] = [];
    for (const r of g.rows) {
      if (r.totals) {
        const add = (status: FlashStatus, n: number) => {
          for (let i = 0; i < n; i++) {
            consults.push({ firstName: "Not named", lastInitial: "", time: null, status, downPaymentCents: null, downPaymentDay: null, method: null, methodOther: null, rpaFiled: false, customerId: null, row: r.row });
          }
        };
        add("sold", r.totals.sold);
        add("not_sold", r.totals.notSold);
        add("nq", r.totals.nq);
        add("push", r.totals.push);
        continue;
      }
      if (!r.status) continue;
      let customerId: string | null = null;
      if (r.firstName && r.lastInitial) {
        customerId = byNameKey.get(`${normKey(r.firstName)}|${r.lastInitial.toLowerCase()}`)?.id ?? null;
      }
      if (r.status === "sold") {
        if (!customerId) report.push({ row: r.row, code: "sale_no_patient" });
        else saleChecks.push({ row: r.row, customerId, day: r.downPaymentDay ?? r.day, outside: !!r.method && r.method !== "revos" });
      }
      consults.push({
        firstName: cleanFirstName(r.firstName ?? "Not named") || "Not named",
        lastInitial: r.lastInitial ?? "",
        time: r.time,
        status: r.status,
        downPaymentCents: r.status === "sold" ? r.downPaymentCents : null,
        downPaymentDay: r.status === "sold" ? (r.downPaymentDay ?? r.day) : null,
        method: r.status === "sold" ? r.method : null,
        methodOther: r.status === "sold" && r.method === "other" ? r.methodOther : null,
        rpaFiled: r.status === "sold" ? r.rpaFiled : false,
        customerId,
        row: r.row,
      });
    }
    if (consults.length) plans.push({ group: g, consults });
  }

  // Payments: RevOS charges for card sales, logged outside payments (CareCredit rows) for the rest.
  if (saleChecks.length) {
    const ids = Array.from(new Set(saleChecks.map((s) => s.customerId)));
    const minDay = saleChecks.reduce((m, s) => (s.day < m ? s.day : m), saleChecks[0].day);
    const maxDay = saleChecks.reduce((m, s) => (s.day > m ? s.day : m), saleChecks[0].day);
    const from = zonedTimeToUtc(`${addDays(minDay, -14)}T00:00`, ctx.tz)!;
    const to = zonedTimeToUtc(`${addDays(maxDay, 15)}T00:00`, ctx.tz)!;
    const [charges, outside] = await Promise.all([
      prisma.charge.findMany({
        where: { customerId: { in: ids }, status: { in: ["paid", "pending", "refunded"] }, createdAt: { gte: from, lt: to } },
        select: { customerId: true, createdAt: true, description: true },
      }),
      prisma.careCredit.findMany({
        where: { customerId: { in: ids }, collectedOn: { gte: from, lt: to } },
        select: { customerId: true, collectedOn: true },
      }),
    ]);
    for (const s of saleChecks) {
      const near = (d: Date, before: number, after: number) => {
        const day = dayInTz(d, ctx.tz);
        return day >= addDays(s.day, -before) && day <= addDays(s.day, after);
      };
      const paid = s.outside
        ? outside.some((o) => o.customerId === s.customerId && near(o.collectedOn, 14, 14))
        : charges.some((c) => c.customerId === s.customerId && !RENEWAL.test(c.description ?? "") && near(c.createdAt, 3, 10));
      report.push({ row: s.row, code: paid ? "sale_matched" : s.outside ? "sale_outside" : "sale_no_payment", id: s.customerId });
    }
  }

  const created = plans.length;
  const flagged = report.filter((x) => ["no_login", "sale_no_patient", "sale_no_payment", "sale_outside"].includes(x.code)).length;
  const skipped = report.filter((x) => ["already_in_revos", "other_clinic", "future_day", "bad_row"].includes(x.code)).length;
  const ratios = new Map<string, { consults: number; sold: number }>();
  for (const p of plans) {
    const cur = ratios.get(p.group.person.name) ?? { consults: 0, sold: 0 };
    cur.consults += p.consults.length;
    cur.sold += p.consults.filter((c) => c.status === "sold").length;
    ratios.set(p.group.person.name, cur);
  }
  const closeRatios = Array.from(ratios, ([implementor, t]) => ({
    implementor,
    consults: t.consults,
    sold: t.sold,
    ratio: t.consults ? Math.round((t.sold / t.consults) * 1000) / 10 : null,
  }));
  if (ctx.dryRun) return { importId: null, rowsTotal: rows.length, created, skipped, flagged, report, closeRatios };

  const imp = await createImport(ctx, "flash_history", rows.length, created, skipped, flagged, report);
  for (const p of plans) {
    const submittedAt = zonedTimeToUtc(`${p.group.day}T18:00`, ctx.tz) ?? new Date();
    const userId = p.group.person.userId!;
    // A report and its consults land together or not at all.
    await prisma.$transaction(async (tx) => {
      const rep = await tx.flashReport.create({
        data: { clinicId: ctx.clinicId, day: p.group.day, userId, implementorId: p.group.person.implementorId, submittedAt, importId: imp },
        select: { id: true },
      });
      await tx.flashConsult.createMany({
        data: p.consults.map((c, i) => ({
          reportId: rep.id,
          leadId: null,
          customerId: c.customerId,
          firstName: c.firstName,
          lastInitial: c.lastInitial,
          time: c.time,
          status: c.status,
          downPaymentCents: c.downPaymentCents,
          downPaymentDay: c.downPaymentDay,
          method: c.method,
          methodOther: c.methodOther,
          rpaFiled: c.rpaFiled,
          position: i,
          // Past consults: nothing to send to the call center.
          leadSyncedStatus: c.status,
        })),
      });
    });
  }
  return { importId: imp, rowsTotal: rows.length, created, skipped, flagged, report, closeRatios };
}

// ── Clinic notes exports ─────────────────────────────────────────────────────

/** A stable id for a note from an export, so importing it again finds it. */
/**
 * A stable id for a note from an export, made from the row itself (the
 * person key it was matched by, its date and text), never the RevOS patient
 * id, so importing it again after two profiles were merged still finds it.
 */
export function exportNoteId(personKey: string, r: { day: string; time: string | null; note: string }): string {
  return crypto.createHash("sha256").update(`${personKey}|${r.day}|${r.time ?? ""}|${r.note}`, "utf8").digest("hex").slice(0, 40);
}

async function importNotes(ctx: Ctx, rows: NoteRow[], source: string, report: ReportItem[]): Promise<SheetImportResult> {
  const customers = await clinicCustomers(ctx.clinicId);
  const byPhone = uniqueIndex(customers, (c) => {
    const p = normalizePhone(c.phone);
    return p && p.length === 10 ? p : null;
  });
  const byEmail = uniqueIndex(customers, (c) => c.email?.trim().toLowerCase() || null);
  const byName = uniqueIndex(customers, (c) => (c.firstName && c.lastName ? `${normKey(c.firstName)}|${normKey(c.lastName)}` : null));

  type Draft = { row: number; customerId: string; externalId: string; notedAt: Date; author: string | null; note: string };
  const drafts: Draft[] = [];
  for (const r of rows) {
    // The row's own phone decides, then its email. A name is used only when
    // the row has neither: a name never overrides a phone or email that
    // points at nobody (or at someone else).
    const email = r.email?.trim().toLowerCase() || null;
    const [map, key, byNameOnly] = r.phone
      ? [byPhone, r.phone, false]
      : email
        ? [byEmail, email, false]
        : [byName, r.firstName && r.lastName ? `${normKey(r.firstName)}|${normKey(r.lastName)}` : null, true];
    const found = key && map.has(key) ? map.get(key) : undefined;
    if (!found) {
      report.push({ row: r.row, code: found === null ? "ambiguous_patient" : "no_patient" });
      continue;
    }
    // A row with both: its email must not belong to someone else's profile.
    if (r.phone && email && found.email && found.email.trim().toLowerCase() !== email) {
      report.push({ row: r.row, code: "patient_mismatch", id: found.id });
      continue;
    }
    if (byNameOnly) report.push({ row: r.row, code: "matched_by_name", id: found.id });
    const notedAt = zonedTimeToUtc(`${r.day}T${r.time ?? "12:00"}`, ctx.tz);
    if (!notedAt) {
      report.push({ row: r.row, code: "bad_date" });
      continue;
    }
    drafts.push({ row: r.row, customerId: found.id, externalId: exportNoteId(`${byNameOnly ? "name" : r.phone ? "phone" : "email"}:${key}`, r), notedAt, author: r.author, note: r.note });
  }
  const existing = drafts.length
    ? await prisma.crmNote.findMany({
        where: { clinicId: ctx.clinicId, source, externalId: { in: drafts.map((d) => d.externalId) } },
        select: { externalId: true },
      })
    : [];
  const have = new Set(existing.map((e) => e.externalId));
  const fresh: Draft[] = [];
  for (const d of drafts) {
    if (have.has(d.externalId)) {
      report.push({ row: d.row, code: "already_there", id: d.customerId });
      continue;
    }
    have.add(d.externalId);
    fresh.push(d);
  }
  // Name-only matches are imported but listed so someone checks them.
  const flagged = report.filter((x) => ["no_patient", "ambiguous_patient", "patient_mismatch", "matched_by_name"].includes(x.code)).length;
  const skipped = report.filter((x) => !["no_patient", "ambiguous_patient", "patient_mismatch", "matched_by_name"].includes(x.code)).length;
  if (ctx.dryRun) return { importId: null, rowsTotal: rows.length, created: fresh.length, skipped, flagged, report };

  const imp = await createImport(ctx, "clinic_notes", rows.length, fresh.length, skipped, flagged, report);
  if (fresh.length) {
    await prisma.crmNote.createMany({
      data: fresh.map((d) => ({
        clinicId: ctx.clinicId,
        customerId: d.customerId,
        source,
        externalId: d.externalId,
        notedAt: d.notedAt,
        author: d.author,
        body: encryptField(d.note) ?? "",
        importId: imp,
      })),
      skipDuplicates: true,
    });
  }
  return { importId: imp, rowsTotal: rows.length, created: fresh.length, skipped, flagged, report };
}

// ── Shared ───────────────────────────────────────────────────────────────────

async function createImport(
  ctx: Ctx,
  kind: SheetKind,
  rowsTotal: number,
  created: number,
  skipped: number,
  flagged: number,
  report: ReportItem[],
): Promise<string> {
  const imp = await prisma.sheetImport.create({
    data: {
      kind,
      clinicId: ctx.clinicId,
      fileName: ctx.fileName,
      rowsTotal,
      created,
      skipped,
      flagged,
      report: { items: report.slice(0, MAX_REPORT_ITEMS), truncated: report.length > MAX_REPORT_ITEMS } as object,
      createdById: ctx.actor.id,
    },
    select: { id: true },
  });
  await logAudit({
    actorId: ctx.actor.id,
    actorRole: ctx.actor.role,
    clinicId: ctx.clinicId,
    action: "sheet_import.apply",
    targetType: "SheetImport",
    targetId: imp.id,
    metadata: { kind, rowsTotal, created, skipped, flagged },
  });
  return imp.id;
}

/** Preview (dryRun) or run one import for a clinic. */
export async function runSheetImport(clinicId: string, body: SheetImportBody, actor: Actor): Promise<SheetImportResult> {
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { id: true, name: true } });
  if (!clinic) throw new Error("clinic not found");
  const rules = await loadRules(clinicId);
  const ctx: Ctx = { clinicId, clinicName: clinic.name, tz: rules.timezone, dryRun: body.dryRun, actor, fileName: body.fileName };
  const report: ReportItem[] = body.problems.map((p) => ({ row: p.row, code: p.code }));
  let result: SheetImportResult;
  if (body.kind === "consults_booked") {
    result = await importConsults(ctx, parseRows(ConsultRowSchema, body.rows, report), report);
  } else if (body.kind === "flash_history") {
    result = await importFlash(ctx, parseRows(FlashHistoryRowSchema, body.rows, report), report);
  } else {
    result = await importNotes(ctx, parseRows(NoteRowSchema, body.rows, report), body.source ?? "aesthetic_record", report);
  }
  result.report.sort((a, b) => a.row - b.row);
  result.report = result.report.slice(0, MAX_REPORT_ITEMS);
  if (body.dryRun) {
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId,
      action: "sheet_import.preview",
      targetType: "Clinic",
      targetId: clinicId,
      metadata: { kind: body.kind, rows: body.rows.length, created: result.created, flagged: result.flagged },
    });
  }
  return result;
}

export type SheetImportView = {
  id: string;
  kind: string;
  fileName: string | null;
  status: string;
  rowsTotal: number;
  created: number;
  skipped: number;
  flagged: number;
  createdAt: string;
  undoneAt: string | null;
  byName: string | null;
};

export async function listSheetImports(where: { clinicId: string | null; kinds: string[] }): Promise<SheetImportView[]> {
  const rows = await prisma.sheetImport.findMany({
    where: { clinicId: where.clinicId, kind: { in: where.kinds } },
    orderBy: { createdAt: "desc" },
    take: 30,
  });
  const userIds = Array.from(new Set(rows.map((r) => r.createdById).filter((x): x is string => !!x)));
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.id, u.name?.trim() || u.email]));
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    fileName: r.fileName,
    status: r.status,
    rowsTotal: r.rowsTotal,
    created: r.created,
    skipped: r.skipped,
    flagged: r.flagged,
    createdAt: r.createdAt.toISOString(),
    undoneAt: r.undoneAt?.toISOString() ?? null,
    byName: r.createdById ? (nameOf.get(r.createdById) ?? null) : null,
  }));
}

/**
 * Undo an import: delete exactly what it created. Rows it skipped (already in
 * RevOS) and everything added by hand stay.
 */
export async function undoSheetImport(
  id: string,
  scope: { clinicId: string | null },
  actor: Actor,
): Promise<{ ok: true; removed: number } | { ok: false; status: number; error: string }> {
  const imp = await prisma.sheetImport.findUnique({ where: { id }, select: { id: true, kind: true, clinicId: true, status: true } });
  if (!imp || imp.clinicId !== scope.clinicId) return { ok: false, status: 404, error: "That import wasn't found." };
  if (imp.status === "undone") return { ok: false, status: 409, error: "That import was already undone." };
  let removed = 0;
  if (imp.kind === "team_schedule") removed = (await prisma.teamShift.deleteMany({ where: { importId: imp.id } })).count;
  else if (imp.kind === "consults_booked") removed = (await prisma.consultBooking.deleteMany({ where: { importId: imp.id } })).count;
  else if (imp.kind === "flash_history") removed = (await prisma.flashReport.deleteMany({ where: { importId: imp.id } })).count;
  else if (imp.kind === "clinic_notes") removed = (await prisma.crmNote.deleteMany({ where: { importId: imp.id } })).count;
  await prisma.sheetImport.update({ where: { id: imp.id }, data: { status: "undone", undoneAt: new Date(), undoneById: actor.id } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: imp.clinicId,
    action: "sheet_import.undo",
    targetType: "SheetImport",
    targetId: imp.id,
    metadata: { kind: imp.kind, removed },
  });
  return { ok: true, removed };
}
