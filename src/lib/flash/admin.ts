/**
 * The admin view of flash reports (/admin/flash-reports and its CSV): reports
 * in a date range, monthly summaries by implementor and by clinic, and the
 * "outside payments" list (Sold consults paid some other way than RevOS:
 * money the clinic collected itself, which RevOS bills the clinic for; the
 * billing formula isn't decided, so this only lists them).
 *
 * Summaries, outside payments and the CSV count submitted reports only;
 * drafts are listed so nobody's day goes missing, but marked and not counted.
 */
import { prisma } from "../prisma";
import { toCsv } from "../csv";
import { addDays, dayInTz, type Day } from "../call-center/time";
import {
  DAY_RE,
  FLASH_CSV_HEADERS,
  flashCsvRows,
  flashTotals,
  summarizeByMonth,
  type FlashCsvConsult,
  type FlashTotals,
  type SummaryRow,
} from "./report";

/** RevOS runs on Central time; "this month" on the admin view is Central. */
export const FLASH_ADMIN_TIMEZONE = "America/Chicago";
/** At most a year per query. */
const MAX_RANGE_DAYS = 366;

export type FlashFilters = { from: Day; to: Day; clinicId: string | null; implementorId: string | null };

function one(v: string | string[] | null | undefined): string {
  return typeof v === "string" ? v : Array.isArray(v) ? (v[0] ?? "") : "";
}

/** Filters from the query string; defaults to this month so far. Bad values fall back. */
export function parseFlashFilters(q: Record<string, string | string[] | undefined>, now: Date): FlashFilters {
  const today = dayInTz(now, FLASH_ADMIN_TIMEZONE);
  let from = one(q.from);
  let to = one(q.to);
  if (!DAY_RE.test(to)) to = today;
  if (!DAY_RE.test(from)) from = `${to.slice(0, 7)}-01`;
  if (from > to) [from, to] = [to, from];
  if (from < addDays(to, -MAX_RANGE_DAYS)) from = addDays(to, -MAX_RANGE_DAYS);
  const id = (v: string) => (/^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : null);
  return { from, to, clinicId: id(one(q.clinicId)), implementorId: id(one(q.implementorId)) };
}

export function filtersQuery(f: FlashFilters): string {
  const p = new URLSearchParams({ from: f.from, to: f.to });
  if (f.clinicId) p.set("clinicId", f.clinicId);
  if (f.implementorId) p.set("implementorId", f.implementorId);
  return p.toString();
}

const REPORT_INCLUDE = {
  clinic: { select: { id: true, name: true } },
  implementor: { select: { id: true, name: true } },
  user: { select: { name: true, email: true } },
  consults: { orderBy: { position: "asc" as const } },
};

export async function loadFlashReports(f: FlashFilters) {
  return prisma.flashReport.findMany({
    where: {
      day: { gte: f.from, lte: f.to },
      ...(f.clinicId ? { clinicId: f.clinicId } : {}),
      ...(f.implementorId ? { implementorId: f.implementorId } : {}),
    },
    include: REPORT_INCLUDE,
    orderBy: [{ day: "desc" }, { createdAt: "desc" }],
    take: 5000,
  });
}

export type LoadedReport = Awaited<ReturnType<typeof loadFlashReports>>[number];

export function filledByName(r: { user: { name: string | null; email: string } }): string {
  return r.user.name?.trim() || r.user.email.split("@")[0];
}

/** The implementor a report counts for: its Implementor record, else whoever filled it in. */
export function implementorNameOf(r: LoadedReport): string {
  return r.implementor?.name ?? filledByName(r);
}

export type OutsidePayment = {
  reportId: string;
  day: Day;
  clinicName: string;
  implementorName: string;
  method: string | null;
  methodOther: string | null;
  amountCents: number;
};

export type FlashAdminView = {
  reports: { report: LoadedReport; totals: FlashTotals; implementorName: string }[];
  totals: FlashTotals;
  submitted: number;
  drafts: number;
  byImplementor: SummaryRow[];
  byClinic: SummaryRow[];
  outside: OutsidePayment[];
};

export function buildFlashAdminView(reports: LoadedReport[]): FlashAdminView {
  const rows = reports.map((report) => ({ report, totals: flashTotals(report.consults), implementorName: implementorNameOf(report) }));
  const done = rows.filter((r) => r.report.submittedAt);
  const totals = flashTotals(done.flatMap((r) => r.report.consults));
  const byImplementor = summarizeByMonth(
    done.map((r) => ({ day: r.report.day, key: r.report.implementorId ?? `user:${r.report.userId}`, name: r.implementorName, totals: r.totals })),
  );
  const byClinic = summarizeByMonth(
    done.map((r) => ({ day: r.report.day, key: r.report.clinicId, name: r.report.clinic.name, totals: r.totals })),
  );
  const outside: OutsidePayment[] = [];
  for (const r of done) {
    for (const c of r.report.consults) {
      if (c.status !== "sold" || !c.method || c.method === "revos") continue;
      outside.push({
        reportId: r.report.id,
        day: c.downPaymentDay ?? r.report.day,
        clinicName: r.report.clinic.name,
        implementorName: r.implementorName,
        method: c.method,
        methodOther: c.methodOther,
        amountCents: c.downPaymentCents ?? 0,
      });
    }
  }
  outside.sort((a, b) => (a.day === b.day ? a.clinicName.localeCompare(b.clinicName) : a.day < b.day ? 1 : -1));
  return { reports: rows, totals, submitted: done.length, drafts: rows.length - done.length, byImplementor, byClinic, outside };
}

/** One CSV row per consult on submitted reports (first name + last initial, as on paper). */
export function flashReportsCsv(reports: LoadedReport[]): { csv: string; rows: number } {
  const consults: FlashCsvConsult[] = [];
  for (const r of [...reports].filter((x) => x.submittedAt).sort((a, b) => (a.day === b.day ? 0 : a.day < b.day ? -1 : 1))) {
    for (const c of r.consults) {
      consults.push({
        day: r.day,
        clinicName: r.clinic.name,
        implementorName: implementorNameOf(r),
        filledBy: filledByName(r),
        submitted: true,
        firstName: c.firstName,
        lastInitial: c.lastInitial,
        time: c.time,
        status: c.status,
        downPaymentCents: c.downPaymentCents,
        downPaymentDay: c.downPaymentDay,
        method: c.method,
        methodOther: c.methodOther,
        rpaFiled: c.rpaFiled,
      });
    }
  }
  return { csv: toCsv(FLASH_CSV_HEADERS, flashCsvRows(consults)), rows: consults.length };
}
