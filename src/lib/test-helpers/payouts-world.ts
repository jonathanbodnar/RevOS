/**
 * An in-memory database for the payout math (payout runs, payroll, the clinic
 * ledger), on top of isolatePrisma(): the rows those modules read, with the
 * relations they select and filter on. Tests push rows straight into it, and
 * `settle` saves a run as payoutRun + payoutLine rows. Made-up data only.
 */
import { prisma } from "../prisma";
import { matches } from "./memory-db";
import { dayToDate, sumLines, type PayoutLineDraft } from "../payouts/rules";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export type PayoutsDb = {
  clinics: Record<string, Row>;
  customers: Row[];
  implementors: Row[];
  charges: Row[];
  careCredits: Row[];
  outside: Row[];
  periods: Row[];
  audit: Row[];
  imports: Row[];
  payoutRuns: Row[];
  payoutLines: Row[];
  payrollRuns: Row[];
  payrollLines: Row[];
  payouts: Row[];
  invoices: Row[];
  invoicePayments: Row[];
};

export function payoutsDb(): PayoutsDb {
  const clinic = (id: string) => ({ id, revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500, payoutsPaidThrough: null });
  return {
    clinics: { A: clinic("A"), B: clinic("B") },
    customers: [],
    implementors: [{ id: "imp", name: "Sam", commissionCents: 14_000 }],
    charges: [],
    careCredits: [],
    outside: [],
    periods: [],
    audit: [],
    imports: [],
    payoutRuns: [],
    payoutLines: [],
    payrollRuns: [],
    payrollLines: [],
    payouts: [],
    invoices: [],
    invoicePayments: [],
  };
}

type Rels = Record<string, (r: Row) => Row | null | undefined>;

/** Rows matching `where`; top-level relation filters (`run: {...}`) are checked on the related row. */
function filter(rows: Row[], where: Row | undefined, rels: Rels = {}): Row[] {
  return rows.filter((r) => {
    if (!where) return true;
    const plain: Row = {};
    for (const [k, c] of Object.entries(where)) {
      if (!rels[k]) {
        plain[k] = c;
        continue;
      }
      const related = rels[k](r);
      if (!related || !matches(related, c)) return false;
    }
    return matches(r, plain);
  });
}

function shape(rows: Row[], a: { distinct?: string[]; orderBy?: Row }): Row[] {
  let out = rows;
  if (a.distinct) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const k = a.distinct!.map((f) => String(r[f])).join("|");
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  if (a.orderBy && !Array.isArray(a.orderBy)) {
    const [[k, dir]] = Object.entries(a.orderBy);
    out = [...out].sort((x, y) => (x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0) * (dir === "desc" ? -1 : 1));
  }
  return out;
}

/** Point the Prisma delegates the payout modules read at `db`. Call after isolatePrisma(). */
export function installPayoutsDb(db: PayoutsDb) {
  const imp = (id: string | null | undefined) => db.implementors.find((i) => i.id === id) ?? null;
  const runOf = (l: Row) => db.payoutRuns.find((r) => r.id === l.runId);
  const payrollRunOf = (l: Row) => db.payrollRuns.find((r) => r.id === l.runId);
  const list = (rows: () => Row[], rels: Rels = {}, attach: (r: Row) => Row = (r) => r) => {
    const first = async (a: Row = {}) => {
      const r = shape(filter(rows(), a.where, rels), a)[0];
      return r ? { ...r, ...attach(r) } : null;
    };
    return {
      findMany: async (a: Row = {}) => shape(filter(rows(), a.where, rels), a).map((r) => ({ ...r, ...attach(r) })),
      findFirst: first,
      findUnique: first,
      count: async (a: Row = {}) => filter(rows(), a.where, rels).length,
    };
  };
  const set = (model: string, delegate: object) => Reflect.set(prisma, model, delegate);

  set("clinic", { ...list(() => Object.values(db.clinics)), findUnique: async (a: Row) => db.clinics[a.where.id] ?? null });
  set("customer", list(() => db.customers, {}, (c) => ({ implementor: imp(c.implementorId) })));
  set("implementor", list(() => db.implementors));
  set("charge", list(() => db.charges));
  set("careCredit", list(() => db.careCredits.map((c) => ({ importBatchId: null, createdAt: c.collectedOn, note: null, ...c }))));
  set("outsidePayment", list(() => db.outside.map((o) => ({ importBatchId: null, createdAt: o.collectedOn, note: null, method: "cash", implementorId: null, ...o })), {}, (o) => ({ implementor: imp(o.implementorId) })));
  set("clinicAutomationsPeriod", list(() => db.periods));
  set("auditLog", list(() => db.audit));
  set("paymentImport", list(() => db.imports));
  set("payoutRun", list(() => db.payoutRuns));
  set("payrollRun", list(() => db.payrollRuns));
  set("payoutLine", list(() => db.payoutLines, { run: runOf }, (l) => ({ run: runOf(l) })));
  set("payrollLine", list(() => db.payrollLines, { run: payrollRunOf }));
  set("clinicPayout", list(() => db.payouts, {}, (p) => ({ payoutRun: db.payoutRuns.find((r) => r.payoutId === p.id) ?? null })));
  set("clinicInvoicePayment", list(() => db.invoicePayments, { invoice: (p) => db.invoices.find((i) => i.id === p.invoiceId) }));
}

let seq = 0;

/** Save computed lines as a run with this status (what settleRun leaves behind). */
export function saveRun(db: PayoutsDb, clinicId: string, first: string, last: string, lines: PayoutLineDraft[], status = "paid") {
  const runId = `run-${++seq}`;
  db.payoutRuns.push({ id: runId, clinicId, periodStart: dayToDate(first), periodEnd: dayToDate(last), status, payoutId: null, createdAt: new Date(), settledAt: new Date() });
  for (const l of lines) db.payoutLines.push({ id: `pl-${++seq}`, runId, ...l });
  const t = sumLines(lines);
  return { runId, lines, net: t.netCents, fee: t.implementorFeeCents };
}
