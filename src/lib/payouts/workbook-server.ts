/**
 * Importing a clinic's revenue workbook: preview first, then apply. Safe to
 * run again (every created row has an import key, so a re-import adds only
 * what's new), and undone as a batch. What it does with each sale:
 *  - paid through RevOS → matched to the patient's charge (nothing created);
 *  - collected by the clinic → an outside payment (or Care Credit), unless
 *    RevOS already has it;
 *  - the implementer → credited to the patient if nobody is yet;
 *  - the $250 RMR → checked against the patient's plan.
 * Invoices tab → clinic invoices (paid amounts recorded as payments).
 * Past checks (Payout tab sections) → payouts, only when asked.
 * Everything that didn't line up goes in the match report.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { reverseFee } from "../reporting";
import { diffDays, type Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { saleAnchorsFor } from "./anchors";
import { clinicMoves, movedAwayFrom } from "./sources";
import { centralDay, clinicAt, dayOf, dayToDate, METHOD_LABEL, periodBounds, RENEWAL_RE } from "./rules";
import { matchImplementor, matchPatients, parseWorkbook, type ParsedWorkbook, type WorkbookSale, type WorkbookSheet } from "./workbook";

export type ReportRow = {
  sheet: string;
  row: number;
  /** created | merged | matched | skipped | unmatched */
  status: "created" | "merged" | "matched" | "skipped" | "unmatched";
  what: string;
  detail: string;
  customerId: string | null;
  /** The name as the workbook has it (so an unmatched row can be found). */
  name?: string | null;
};

export type ImportPlan = {
  outside: { key: string; customerId: string; implementorId: string | null; method: WorkbookSale["outsideMethod"]; amountCents: number; day: Day; row: ReportRow }[];
  implementorCredits: { customerId: string; implementorId: string; row: ReportRow }[];
  invoices: { key: string; number: string; amountCents: number; paidCents: number; issuedOn: Day | null; kind: string | null; note: string | null; row: ReportRow }[];
  invoicePayments: { invoiceId: string; amountCents: number; paidOn: Day; row: ReportRow }[];
  payouts: { amountCents: number; paidOn: Day; note: string; row: ReportRow }[];
  /**
   * The last day the workbook's past checks paid out. Becomes the clinic's
   * payoutsPaidThrough, so payout runs never pay those days again.
   */
  paidThrough: Day | null;
  report: ReportRow[];
  summary: { sales: number; matched: number; created: number; merged: number; skipped: number; unmatched: number; tabs: string[] };
};

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const near = (a: Day, b: Day, days: number) => Math.abs(diffDays(a, b)) <= days;

export async function planImport(clinicId: string, sheets: WorkbookSheet[], opts: { pastChecks: boolean }): Promise<{ parsed: ParsedWorkbook; plan: ImportPlan }> {
  const parsed = parseWorkbook(sheets);
  const [patients, implementors, charges, subs, outside, careCredits, invoices, payouts] = await Promise.all([
    prisma.customer.findMany({ where: { clinicId }, select: { id: true, firstName: true, lastName: true, implementorId: true } }),
    prisma.implementor.findMany({ select: { id: true, name: true } }),
    prisma.charge.findMany({
      where: { clinicId, status: { in: ["paid", "refunded"] } },
      select: { id: true, customerId: true, amountCents: true, description: true, createdAt: true },
    }),
    prisma.subscription.findMany({ where: { clinicId }, select: { customerId: true, amountCents: true, startOn: true, createdAt: true } }),
    prisma.outsidePayment.findMany({ where: { clinicId }, select: { customerId: true, amountCents: true, collectedOn: true, importKey: true } }),
    prisma.careCredit.findMany({ where: { clinicId }, select: { customerId: true, amountCents: true, collectedOn: true, importKey: true } }),
    prisma.clinicInvoice.findMany({ where: { clinicId }, select: { id: true, number: true, amountCents: true, paidCents: true, status: true } }),
    prisma.clinicPayout.findMany({ where: { clinicId }, select: { amountCents: true, paidOn: true } }),
  ]);
  const runs = await prisma.payoutRun.findMany({ where: { clinicId }, select: { periodStart: true, periodEnd: true } });
  const importKeys = new Set([...outside, ...careCredits].flatMap((r) => (r.importKey ? [r.importKey] : [])));
  const implementorOf = new Map(patients.map((p) => [p.id, p.implementorId]));
  const plan: ImportPlan = {
    outside: [],
    implementorCredits: [],
    invoices: [],
    invoicePayments: [],
    payouts: [],
    paidThrough: null,
    report: [],
    summary: { sales: parsed.sales.length, matched: 0, created: 0, merged: 0, skipped: 0, unmatched: 0, tabs: parsed.tabs },
  };
  const report = (r: ReportRow) => {
    plan.report.push(r);
    plan.summary[r.status] += 1;
    return r;
  };
  for (const s of parsed.skipped) report({ sheet: s.sheet, row: s.row, status: "skipped", what: "Row", detail: s.reason, customerId: null });

  const credited = new Map<string, string>(); // customer → implementor this import credits
  for (const sale of parsed.sales) {
    const base = { sheet: sale.sheet, row: sale.row, name: sale.name };
    let candidates = matchPatients(sale.name, patients);
    // Several patients share the name: the one with a matching RevOS charge.
    if (candidates.length > 1 && sale.revosCents > 0) {
      const withCharge = candidates.filter((p) => charges.some((c) => c.customerId === p.id && chargeMatches(c, sale)));
      if (withCharge.length === 1) candidates = withCharge;
    }
    if (candidates.length !== 1) {
      report({ ...base, status: "unmatched", what: `Sale ${sale.date}`, detail: candidates.length ? `${candidates.length} patients have this name; none could be told apart.` : "No patient with this name at this clinic.", customerId: null });
      continue;
    }
    const patient = candidates[0];
    const at = { ...base, customerId: patient.id };

    if (sale.revosCents > 0) {
      const hit = charges.find((c) => c.customerId === patient.id && chargeMatches(c, sale));
      report(
        hit
          ? { ...at, status: "matched", what: `RevOS payment ${money(sale.revosCents)}`, detail: `Charge on ${centralDay(hit.createdAt)}.`, customerId: patient.id }
          : { ...at, status: "unmatched", what: `RevOS payment ${money(sale.revosCents)}`, detail: `No RevOS charge for this amount within 10 days of ${sale.date}.`, customerId: patient.id },
      );
    }

    if (sale.outsideCents > 0) {
      const method = sale.outsideMethod;
      const key = `wb:${clinicId}:${sha(`${sale.name.toLowerCase()}|${sale.date}|${sale.outsideCents}|${method}`)}`;
      const label = `${method === "care_credit" ? METHOD_LABEL.care_credit : METHOD_LABEL[method]} ${money(sale.outsideCents)}`;
      const already = [...outside, ...careCredits].find(
        (o) => o.customerId === patient.id && o.amountCents === sale.outsideCents && near(dayOf(o.collectedOn), sale.date, 3),
      );
      if (importKeys.has(key)) {
        report({ ...at, status: "skipped", what: label, detail: "Imported before.", customerId: patient.id });
      } else if (already) {
        report({ ...at, status: "skipped", what: label, detail: `Already logged in RevOS on ${dayOf(already.collectedOn)}.`, customerId: patient.id });
      } else {
        const implementor = sale.implementer ? matchImplementor(sale.implementer, implementors) : null;
        const row = report({ ...at, status: "created", what: label, detail: `Paid at the clinic on ${sale.date}${method === "other" ? " (method not given: logged as Other)" : ""}.`, customerId: patient.id });
        plan.outside.push({ key, customerId: patient.id, implementorId: implementor?.id ?? implementorOf.get(patient.id) ?? null, method, amountCents: sale.outsideCents, day: sale.date, row });
        importKeys.add(key);
      }
    }

    if (sale.implementer) {
      const imp = matchImplementor(sale.implementer, implementors);
      const current = credited.get(patient.id) ?? implementorOf.get(patient.id) ?? null;
      if (!imp) {
        report({ ...at, status: "unmatched", what: "Implementer", detail: `"${sale.implementer}" isn't an implementor in RevOS.`, customerId: patient.id });
      } else if (!current) {
        const row = report({ ...at, status: "merged", what: "Implementer", detail: `${imp.name} credited (nobody was).`, customerId: patient.id });
        plan.implementorCredits.push({ customerId: patient.id, implementorId: imp.id, row });
        credited.set(patient.id, imp.id);
      } else if (current !== imp.id) {
        const name = implementors.find((i) => i.id === current)?.name ?? "someone else";
        report({ ...at, status: "unmatched", what: "Implementer", detail: `Workbook says ${imp.name}; RevOS credits ${name}. Left as it is.`, customerId: patient.id });
      }
    }

    if (sale.rmrCents > 0) {
      const plans = subs.filter((p) => p.customerId === patient.id && (reverseFee(p.amountCents).baseCents === sale.rmrCents || p.amountCents === sale.rmrCents));
      if (!plans.length) {
        report({ ...at, status: "unmatched", what: `RMR ${money(sale.rmrCents)}`, detail: "No plan for this amount in RevOS.", customerId: patient.id });
      } else if (sale.paymentStart) {
        const starts = plans.map((p) => dayOf(p.startOn ?? p.createdAt));
        if (!starts.some((d) => near(d, sale.paymentStart as Day, 3))) {
          report({ ...at, status: "unmatched", what: `RMR start ${sale.paymentStart}`, detail: `RevOS's plan starts ${starts.join(", ")}.`, customerId: patient.id });
        }
      }
    }
  }

  const byNumber = new Map(invoices.map((i) => [i.number.replace(/^0+/, ""), i]));
  for (const inv of parsed.invoices) {
    const base = { sheet: "Invoices", row: inv.row, customerId: null };
    const existing = byNumber.get(inv.number.replace(/^0+/, ""));
    const what = `Invoice ${inv.number} (${money(inv.dueCents)})`;
    if (existing) {
      if (inv.paidCents > existing.paidCents && existing.status !== "void" && inv.paidCents <= existing.amountCents) {
        const row = report({ ...base, status: "merged", what, detail: `Payment of ${money(inv.paidCents - existing.paidCents)} recorded (the workbook shows more paid).` });
        plan.invoicePayments.push({ invoiceId: existing.id, amountCents: inv.paidCents - existing.paidCents, paidOn: inv.date ?? centralDay(new Date()), row });
      } else {
        report({ ...base, status: "skipped", what, detail: "Already in RevOS." });
      }
      continue;
    }
    const row = report({ ...base, status: "created", what, detail: inv.paidCents > 0 ? `${money(inv.paidCents)} already paid.` : "Nothing paid yet." });
    plan.invoices.push({ key: `wbinv:${clinicId}:${inv.number}`, number: inv.number, amountCents: inv.dueCents, paidCents: inv.paidCents, issuedOn: inv.date, kind: inv.type, note: inv.notes, row });
  }

  for (const check of parsed.checks) {
    const base = { sheet: "Payout", row: 0, customerId: null };
    const what = `Check "${check.section}" (${money(check.totalCents)})`;
    if (!opts.pastChecks) {
      report({ ...base, status: "skipped", what, detail: "Past checks weren't selected." });
      continue;
    }
    if (check.totalCents <= 0 || !check.last) {
      report({ ...base, status: "skipped", what, detail: check.totalCents <= 0 ? "The clinic owed RevOS for this period; its invoice comes from the Invoices tab." : "Couldn't read the dates in this section's title." });
      continue;
    }
    const last = check.last;
    const firstDay = check.first ?? last;
    if (runs.some((r) => dayOf(r.periodStart) <= last && dayOf(r.periodEnd) >= firstDay)) {
      report({ ...base, status: "unmatched", what, detail: "RevOS payout runs already cover some of these days, so this check isn't recorded." });
      continue;
    }
    // Paid by the workbook: payout runs never pay these days again.
    if (!plan.paidThrough || last > plan.paidThrough) plan.paidThrough = last;
    const dupe = payouts.find((p) => Math.abs(p.amountCents - check.totalCents) <= 100 && near(dayOf(p.paidOn), last, 10));
    if (dupe) {
      report({ ...base, status: "skipped", what, detail: `A payout of ${money(dupe.amountCents)} on ${dayOf(dupe.paidOn)} is already recorded.` });
      continue;
    }
    const row = report({ ...base, status: "created", what, detail: `Recorded as a payout on ${last}; payout runs start after ${last}.` });
    plan.payouts.push({ amountCents: check.totalCents, paidOn: last, note: `Workbook: ${check.section}`, row });
  }
  return { parsed, plan };
}

/** A RevOS charge for a workbook sale: same price (or same total) within 10 days. */
function chargeMatches(c: { amountCents: number; description: string | null; createdAt: Date }, sale: WorkbookSale): boolean {
  if (RENEWAL_RE.test(c.description ?? "")) return false;
  const priceOk = reverseFee(c.amountCents).baseCents === sale.revosCents || c.amountCents === sale.revosCents;
  return priceOk && near(centralDay(c.createdAt), sale.date, 10);
}

export type ImportChanges = {
  implementorCredits: { customerId: string; implementorId: string }[];
  invoicePaymentIds: string[];
  /** The clinic's payoutsPaidThrough before and after this import (null: not changed). */
  paidThrough?: { before: Day | null; after: Day } | null;
  /**
   * The charges RevOS had paid on or before the new paid-through day when the
   * import ran: the workbook paid those. One dated then that settles later
   * isn't here, so a payout run takes it (sources.ts workbookCoverage).
   */
  coveredChargeIds?: string[];
};

/** The clinic's charges paid on or before `through` right now (where the patient was when they paid). */
async function chargesPaidThrough(tx: Prisma.TransactionClient, clinicId: string, through: Day): Promise<string[]> {
  const moves = await clinicMoves();
  const movedAway = movedAwayFrom(moves, clinicId);
  const rows = await tx.charge.findMany({
    where: {
      status: { in: ["paid", "refunded"] },
      createdAt: { lt: periodBounds(through, through).to },
      ...(movedAway.length ? { OR: [{ clinicId }, { customerId: { in: movedAway } }] } : { clinicId }),
    },
    select: { id: true, customerId: true, clinicId: true, createdAt: true },
  });
  return rows.filter((c) => clinicAt(moves.get(c.customerId), c.createdAt, c.clinicId) === clinicId).map((c) => c.id);
}

/** Apply a plan (recomputed now, so it's exactly what the data says). */
export async function applyImport(input: { clinicId: string; sheets: WorkbookSheet[]; fileName: string | null; pastChecks: boolean; actorId: string }) {
  const { plan } = await planImport(input.clinicId, input.sheets, { pastChecks: input.pastChecks });
  try {
    return await prisma.$transaction(
      async (tx) => {
        const batch = await tx.paymentImport.create({
          data: {
            clinicId: input.clinicId,
            kind: "revenue_workbook",
            fileName: input.fileName?.slice(0, 200) ?? null,
            summaryJson: JSON.stringify(plan.summary),
            reportJson: JSON.stringify(plan.report),
            changesJson: "{}",
            createdById: input.actorId,
          },
        });
        for (const o of plan.outside) {
          if (o.method === "care_credit") {
            await tx.careCredit.create({
              data: { clinicId: input.clinicId, customerId: o.customerId, amountCents: o.amountCents, collectedOn: dayToDate(o.day), note: "From the revenue workbook", source: "workbook", createdById: input.actorId, importBatchId: batch.id, importKey: o.key },
            });
          } else {
            await tx.outsidePayment.create({
              data: { clinicId: input.clinicId, customerId: o.customerId, implementorId: o.implementorId, method: o.method, amountCents: o.amountCents, collectedOn: dayToDate(o.day), note: "From the revenue workbook", createdById: input.actorId, importBatchId: batch.id, importKey: o.key },
            });
          }
        }
        const changes: ImportChanges = { implementorCredits: [], invoicePaymentIds: [] };
        for (const c of plan.implementorCredits) {
          // Only if still nobody: never overwrite a credit someone set meanwhile.
          const done = await tx.customer.updateMany({ where: { id: c.customerId, implementorId: null }, data: { implementorId: c.implementorId } });
          if (done.count === 1) changes.implementorCredits.push({ customerId: c.customerId, implementorId: c.implementorId });
        }
        for (const inv of plan.invoices) {
          const issued = inv.issuedOn ?? centralDay(new Date());
          const created = await tx.clinicInvoice.create({
            data: {
              clinicId: input.clinicId,
              number: inv.number,
              issuedOn: dayToDate(issued),
              amountCents: inv.amountCents,
              paidCents: inv.paidCents,
              status: inv.paidCents >= inv.amountCents ? "paid" : "open",
              kind: inv.kind,
              note: inv.note,
              createdById: input.actorId,
              importBatchId: batch.id,
              importKey: inv.key,
            },
          });
          if (inv.paidCents > 0) {
            await tx.clinicInvoicePayment.create({ data: { invoiceId: created.id, amountCents: inv.paidCents, paidOn: dayToDate(issued), note: "From the revenue workbook", createdById: input.actorId } });
          }
        }
        for (const p of plan.invoicePayments) {
          const inv = await tx.clinicInvoice.findUniqueOrThrow({ where: { id: p.invoiceId } });
          const paidCents = Math.min(inv.amountCents, inv.paidCents + p.amountCents);
          await tx.clinicInvoice.update({ where: { id: inv.id }, data: { paidCents, status: paidCents >= inv.amountCents ? "paid" : "open" } });
          const pay = await tx.clinicInvoicePayment.create({ data: { invoiceId: inv.id, amountCents: paidCents - inv.paidCents, paidOn: dayToDate(p.paidOn), note: "From the revenue workbook", createdById: input.actorId } });
          changes.invoicePaymentIds.push(pay.id);
        }
        for (const p of plan.payouts) {
          await tx.clinicPayout.create({ data: { clinicId: input.clinicId, amountCents: p.amountCents, paidOn: dayToDate(p.paidOn), note: p.note.slice(0, 300), createdById: input.actorId, importBatchId: batch.id } });
        }
        if (plan.paidThrough) {
          const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: input.clinicId }, select: { payoutsPaidThrough: true } });
          const before = clinic.payoutsPaidThrough ? dayOf(clinic.payoutsPaidThrough) : null;
          if (!before || plan.paidThrough > before) {
            await tx.clinic.update({ where: { id: input.clinicId }, data: { payoutsPaidThrough: dayToDate(plan.paidThrough) } });
            changes.paidThrough = { before, after: plan.paidThrough };
            changes.coveredChargeIds = await chargesPaidThrough(tx, input.clinicId, plan.paidThrough);
          }
        }
        await tx.paymentImport.update({ where: { id: batch.id }, data: { changesJson: JSON.stringify(changes) } });
        return { batchId: batch.id, summary: plan.summary };
      },
      { timeout: 60_000 },
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      throw new PayoutError("Another import of this workbook ran at the same time. Look at the import list and try again.", 409);
    }
    throw e;
  }
}

/**
 * Undo a batch: removes what it created and puts back what it changed.
 * Refused when settled money relied on it: a payment it created on a settled
 * payout run, an invoice paid since, commission payroll paid on its sales or
 * for patients it credited, a settled payout run that docked a credited
 * patient's commission or paid a patient's later payments without one because
 * the import's payment came first, or a payout run settled after it (they
 * start after its paid-through day).
 */
export async function undoImport(batchId: string, actorId: string) {
  return prisma.$transaction(async (tx) => {
    const batch = await tx.paymentImport.findUnique({ where: { id: batchId } });
    if (!batch) throw new PayoutError("Import not found.", 404);
    if (batch.status !== "applied") throw new PayoutError("This import was already undone.", 409);
    const [ops, ccs] = await Promise.all([
      tx.outsidePayment.findMany({ where: { importBatchId: batch.id }, select: { id: true, customerId: true } }),
      tx.careCredit.findMany({ where: { importBatchId: batch.id }, select: { id: true, customerId: true } }),
    ]);
    const onRuns = await tx.payoutLine.count({
      where: {
        run: { status: { not: "draft" } },
        OR: [{ outsidePaymentId: { in: ops.map((o) => o.id) } }, { careCreditId: { in: ccs.map((c) => c.id) } }],
      },
    });
    if (onRuns > 0) throw new PayoutError("Some payments from this import are on a settled payout run. Reopen that run first.", 409);
    const invoicesPaidSince = await tx.clinicInvoicePayment.count({
      where: { invoice: { importBatchId: batch.id }, note: { not: "From the revenue workbook" } },
    });
    if (invoicesPaidSince > 0) throw new PayoutError("Payments were recorded on an imported invoice since. Undo those first.", 409);
    const changes = JSON.parse(batch.changesJson || "{}") as Partial<ImportChanges>;
    // Commission already paid on these sales (or for the patients this import credited) can't be unpaid.
    const credited = (changes.implementorCredits ?? []).map((c) => c.customerId);
    const paidCommission = await tx.payrollLine.count({
      where: {
        kind: "commission",
        run: { status: "paid" },
        OR: [{ outsidePaymentId: { in: ops.map((o) => o.id) } }, { careCreditId: { in: ccs.map((c) => c.id) } }, { customerId: { in: credited } }],
      },
    });
    if (paidCommission > 0) throw new PayoutError("A paid payroll run already paid commission on sales from this import. Reopen that payroll run first.", 409);
    // Settled payout runs that docked the commission of a patient this import credited.
    const dockedCredited = await tx.payoutLine.count({
      where: { customerId: { in: credited }, implementorFeeCents: { not: 0 }, run: { status: { not: "draft" } } },
    });
    if (dockedCredited > 0) throw new PayoutError("A settled payout run already took the commission for a patient this import credited. Reopen that run first.", 409);
    // Settled payout runs that paid a patient's later payments with no commission because this import's payment came first.
    const importedIds = new Set([...ops.map((o) => o.id), ...ccs.map((c) => c.id)]);
    const anchors = await saleAnchorsFor([...ops, ...ccs].map((r) => r.customerId));
    const firstHere = [...anchors.values()].filter((a) => a.source !== "charge" && importedIds.has(a.id)).map((a) => a.customerId);
    const paidAsLater = firstHere.length
      ? await tx.payoutLine.count({ where: { customerId: { in: firstHere }, kind: { in: ["sale", "outside"] }, run: { status: { not: "draft" } } } })
      : 0;
    if (paidAsLater > 0) throw new PayoutError("A settled payout run paid these patients' later payments without a commission because a payment from this import came first. Reopen that run first.", 409);
    // Runs settled after this import relied on its paid-through day.
    if (changes.paidThrough) {
      const settledAfter = await tx.payoutRun.count({ where: { clinicId: batch.clinicId, status: { not: "draft" }, settledAt: { gt: batch.createdAt } } });
      if (settledAfter > 0) throw new PayoutError("Payout runs were settled after this import (they start after its past checks). Reopen them first.", 409);
    }
    await tx.outsidePayment.deleteMany({ where: { importBatchId: batch.id } });
    await tx.careCredit.deleteMany({ where: { importBatchId: batch.id } });
    await tx.clinicInvoice.deleteMany({ where: { importBatchId: batch.id } });
    await tx.clinicPayout.deleteMany({ where: { importBatchId: batch.id, payoutRun: { is: null } } });
    for (const c of changes.implementorCredits ?? []) {
      // Only where it's still the credit this import set.
      await tx.customer.updateMany({ where: { id: c.customerId, implementorId: c.implementorId }, data: { implementorId: null } });
    }
    for (const id of changes.invoicePaymentIds ?? []) {
      const pay = await tx.clinicInvoicePayment.findUnique({ where: { id }, include: { invoice: true } });
      if (!pay) continue;
      const paidCents = Math.max(0, pay.invoice.paidCents - pay.amountCents);
      await tx.clinicInvoice.update({ where: { id: pay.invoiceId }, data: { paidCents, status: pay.invoice.status === "void" ? "void" : paidCents >= pay.invoice.amountCents ? "paid" : "open" } });
      await tx.clinicInvoicePayment.delete({ where: { id } });
    }
    if (changes.paidThrough) {
      // Only where it's still the day this import set.
      await tx.clinic.updateMany({
        where: { id: batch.clinicId, payoutsPaidThrough: dayToDate(changes.paidThrough.after) },
        data: { payoutsPaidThrough: changes.paidThrough.before ? dayToDate(changes.paidThrough.before) : null },
      });
    }
    await tx.paymentImport.update({ where: { id: batch.id }, data: { status: "undone", undoneAt: new Date(), undoneById: actorId } });
    return { clinicId: batch.clinicId };
  });
}
