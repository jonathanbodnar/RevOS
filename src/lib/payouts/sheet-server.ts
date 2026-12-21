/**
 * The payouts sheet's database side (sheet.ts has the rules): the lines it
 * adds to payout runs, the grid's data for a clinic and month, saving values,
 * columns and rows, and the totals Reports shows. Every change is one
 * payout_sheet.* audit row (no patient names or amounts typed as text).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { PayoutError } from "./errors";
import { adjustmentLine, periodBounds, type PayoutLineDraft } from "./rules";
import { clinicMoves, paidAt } from "./sources";
import { cleanValue, columnView, dueEffect, isColumnType, isEditableRow, MAX_COLUMNS, rowKeyOf, type SheetColumn } from "./sheet";

type Db = Prisma.TransactionClient;

/** One sheet change or settle per clinic at a time (runs.ts settleRun takes it too). */
export async function lockSheet(tx: Db, clinicId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout-sheet:${clinicId}`}))`;
}

const PAID = ["paid", "refunded"];
const splitCellKey = (lineKey: string) => {
  // cell:<columnId>:<rowKey>, and a row key has a colon of its own.
  const rest = lineKey.slice(5);
  const at = rest.indexOf(":");
  return at > 0 ? { columnId: rest.slice(0, at), rowKey: rest.slice(at + 1) } : null;
};
const idOf = (rowKey: string, kind: string) => (rowKey.startsWith(`${kind}:`) ? rowKey.slice(kind.length + 1) : null);

type CellRow = { columnId: string; rowKey: string; occurredOn: Date; customerId: string | null; value: string; column: { effect: string } };

/** Cells whose row still exists (a payment still paid, a row not removed): values on rows that are gone are never paid. */
async function onLiveRows(db: Db, cells: CellRow[]): Promise<CellRow[]> {
  const ids = (kind: string) => [...new Set(cells.flatMap((c) => (idOf(c.rowKey, kind) ? [idOf(c.rowKey, kind)!] : [])))];
  const [charges, careCredits, outside, adjustments] = await Promise.all([
    ids("charge").length ? db.charge.findMany({ where: { id: { in: ids("charge") }, status: { in: PAID } }, select: { id: true } }) : [],
    ids("carecredit").length ? db.careCredit.findMany({ where: { id: { in: ids("carecredit") } }, select: { id: true } }) : [],
    ids("outside").length ? db.outsidePayment.findMany({ where: { id: { in: ids("outside") } }, select: { id: true } }) : [],
    ids("adjustment").length ? db.payoutAdjustment.findMany({ where: { id: { in: ids("adjustment") }, deletedAt: null }, select: { id: true } }) : [],
  ]);
  const live = new Set([
    ...charges.map((r) => `charge:${r.id}`),
    ...careCredits.map((r) => `carecredit:${r.id}`),
    ...outside.map((r) => `outside:${r.id}`),
    ...adjustments.map((r) => `adjustment:${r.id}`),
  ]);
  return cells.filter((c) => isEditableRow(c.rowKey) && live.has(c.rowKey));
}

const CELL_SELECT = { columnId: true, rowKey: true, occurredOn: true, customerId: true, value: true, column: { select: { effect: true } } } as const;
const PAYING_COLUMN = { type: "money", effect: { in: ["add", "subtract"] }, archivedAt: null };

/**
 * The sheet's lines for a clinic up to an instant: rows added and values in
 * money columns that change the due, from any day (an old one is paid by the
 * next run, like a late payment). computeRunLines takes the ones no other run
 * holds; each line key is paid once.
 */
export async function sheetLines(clinicId: string, to: Date, db: Db = prisma): Promise<PayoutLineDraft[]> {
  const [adjustments, cells] = await Promise.all([
    db.payoutAdjustment.findMany({ where: { clinicId, deletedAt: null, occurredOn: { lt: to } }, select: { id: true, occurredOn: true, amountCents: true } }),
    db.payoutSheetCell.findMany({ where: { clinicId, occurredOn: { lt: to }, column: PAYING_COLUMN }, select: CELL_SELECT }),
  ]);
  const out: PayoutLineDraft[] = [];
  for (const a of adjustments) if (a.amountCents) out.push(adjustmentLine({ lineKey: `adjustment:${a.id}`, occurredOn: a.occurredOn, cents: a.amountCents }));
  for (const c of await onLiveRows(db, cells)) {
    const cents = dueEffect(c.column.effect, c.value);
    if (cents) out.push(adjustmentLine({ lineKey: `cell:${c.columnId}:${c.rowKey}`, occurredOn: c.occurredOn, cents, customerId: c.customerId }));
  }
  return out;
}

/**
 * Settling: every sheet line on the run must still be what the sheet says
 * (under lockSheet, so no value changes in between). Otherwise the person is
 * asked to look again, rather than a run paying an old amount for a value
 * that then shows as paid.
 */
export async function assertSheetLinesCurrent(tx: Db, runId: string): Promise<void> {
  const lines = await tx.payoutLine.findMany({ where: { runId, kind: "adjustment" }, select: { lineKey: true, netCents: true, occurredOn: true } });
  if (!lines.length) return;
  const now = new Map<string, number>();
  const dayNow = new Map<string, number>();
  const adjIds = lines.flatMap((l) => (l.lineKey.startsWith("adjustment:") ? [l.lineKey.slice(11)] : []));
  if (adjIds.length) {
    for (const a of await tx.payoutAdjustment.findMany({ where: { id: { in: adjIds }, deletedAt: null }, select: { id: true, amountCents: true, occurredOn: true } })) {
      now.set(`adjustment:${a.id}`, a.amountCents);
      dayNow.set(`adjustment:${a.id}`, a.occurredOn.getTime());
    }
  }
  const keys = lines.flatMap((l) => (l.lineKey.startsWith("cell:") && splitCellKey(l.lineKey) ? [splitCellKey(l.lineKey)!] : []));
  if (keys.length) {
    const cells = await tx.payoutSheetCell.findMany({
      where: { columnId: { in: [...new Set(keys.map((k) => k.columnId))] }, rowKey: { in: [...new Set(keys.map((k) => k.rowKey))] }, column: PAYING_COLUMN },
      select: CELL_SELECT,
    });
    for (const c of await onLiveRows(tx, cells)) {
      now.set(`cell:${c.columnId}:${c.rowKey}`, dueEffect(c.column.effect, c.value));
      dayNow.set(`cell:${c.columnId}:${c.rowKey}`, c.occurredOn.getTime());
    }
  }
  for (const l of lines) {
    // The amount, and the day (a row moved after the run's period isn't this run's).
    if (now.get(l.lineKey) !== l.netCents || dayNow.get(l.lineKey) !== l.occurredOn.getTime()) throw new PayoutError("A value on the payouts sheet changed since this run was worked out. Look it over again before settling.", 409);
  }
}

/** Line keys a settled run holds (their values can't change any more). */
export async function settledKeys(keys: string[], db: Db = prisma): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await db.payoutLine.findMany({ where: { lineKey: { in: keys }, run: { status: { in: ["paid", "invoiced", "closed"] } } }, select: { lineKey: true } });
  return new Set(rows.map((r) => r.lineKey));
}

export type SheetRow = {
  rowKey: string;
  lineKey: string;
  day: string;
  kind: string;
  method: string;
  customerId: string | null;
  customerName: string | null;
  description: string | null;
  grossCents: number;
  clinicShareCents: number;
  revosShareCents: number;
  implementorFeeCents: number;
  collectedByClinicCents: number;
  deductionCents: number;
  netCents: number;
  /** On a settled run: money columns that change the due can't change here any more. */
  settled: boolean;
  /** A row Lisa added (edit or delete it while not settled). */
  adjustmentId: string | null;
  /** Takes values in her columns (payments and added rows; see isEditableRow). */
  editable: boolean;
};

export type SheetData = {
  clinicId: string;
  month: string;
  rows: SheetRow[];
  columns: SheetColumn[];
  /** columnId → rowKey → value */
  cells: Record<string, Record<string, string>>;
  /** Locked cells (cell:<column>:<row> on a settled run). */
  lockedCells: string[];
  totals: { netCents: number; sheetAdjustmentsCents: number };
};

const monthDays = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { first: `${month}-01`, last: `${month}-${String(last).padStart(2, "0")}` };
};
const dayOf = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

export async function activeColumns(): Promise<SheetColumn[]> {
  return (await prisma.payoutSheetColumn.findMany({ where: { archivedAt: null }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] })).map(columnView);
}

/** The grid for one clinic and month: its ledger lines, Lisa's columns and their values. */
export async function sheetData(clinicId: string, month: string, now = new Date()): Promise<SheetData> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new PayoutError("Pick a month.", 400);
  const { clinicLines } = await import("./ledger");
  const { first, last } = monthDays(month);
  const window = periodBounds(first, last);
  const [{ lines }, columns] = await Promise.all([clinicLines(clinicId, window, now), activeColumns()]);
  const rows: SheetRow[] = [];
  let sheetAdjustmentsCents = 0;
  for (const l of lines) {
    // A money column's own line shows as its value in the column, not as a row.
    if (l.kind === "adjustment" && l.lineKey.startsWith("cell:")) {
      sheetAdjustmentsCents += l.netCents;
      continue;
    }
    rows.push({
      rowKey: rowKeyOf(l),
      lineKey: l.lineKey,
      day: dayOf(l.bookedOn),
      kind: l.kind,
      method: l.method,
      customerId: l.customerId,
      customerName: l.customerName,
      description: l.description,
      grossCents: l.grossCents,
      clinicShareCents: l.clinicShareCents,
      revosShareCents: l.revosShareCents,
      implementorFeeCents: l.implementorFeeCents,
      collectedByClinicCents: l.collectedByClinicCents,
      deductionCents: l.deductionCents,
      netCents: l.netCents,
      settled: !!l.runId,
      adjustmentId: l.kind === "adjustment" && l.lineKey.startsWith("adjustment:") ? l.lineKey.slice(11) : null,
      editable: isEditableRow(rowKeyOf(l)),
    });
  }
  const keys = rows.map((r) => r.rowKey);
  const cellRows = keys.length && columns.length ? await prisma.payoutSheetCell.findMany({ where: { rowKey: { in: keys }, columnId: { in: columns.map((c) => c.id) }, clinicId } }) : [];
  const cells: Record<string, Record<string, string>> = {};
  for (const c of cellRows) (cells[c.columnId] ??= {})[c.rowKey] = c.value;
  const effectCols = columns.filter((c) => c.type === "money" && c.effect !== "none").map((c) => c.id);
  const locked = await settledKeys(cellRows.filter((c) => effectCols.includes(c.columnId)).map((c) => `cell:${c.columnId}:${c.rowKey}`));
  return {
    clinicId,
    month,
    rows,
    columns,
    cells,
    lockedCells: [...locked],
    totals: { netCents: lines.reduce((s, l) => s + l.netCents, 0), sheetAdjustmentsCents },
  };
}

type Actor = { id: string; role: string };

const audit = (actor: Actor, clinicId: string | null, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>) =>
  logAudit({ actorId: actor.id, actorRole: actor.role, clinicId, action, targetType, targetId, metadata });

const todayCentral = () => dayOf(new Date());

/**
 * A row's day: today or before, and after the clinic's last settled run (a
 * day that run covered would count on the next open day and leave the month
 * it was added on, so it could be added twice).
 */
async function checkRowDay(db: Db, clinicId: string, day: string): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new PayoutError("Pick a day.", 400);
  if (day > todayCentral()) throw new PayoutError("Pick today or a day before (a run pays days that are over).", 400);
  const last = await db.payoutRun.findFirst({ where: { clinicId, status: { in: ["paid", "invoiced", "closed"] } }, orderBy: { periodEnd: "desc" }, select: { periodEnd: true } });
  const paidThrough = last ? dayOf(new Date(last.periodEnd.getTime() + 12 * 3_600_000)) : null;
  if (paidThrough && day <= paidThrough) {
    throw new PayoutError(`This clinic's runs are paid through ${paidThrough}. Date the row after that; the next run pays it.`, 400);
  }
}

/**
 * The day and patient a row is for, from its own record, and that it's this
 * clinic's (a payment saved with the clinic or its patient, or one of the
 * clinic's runs paid it). The day decides which run pays a money value.
 */
async function rowFacts(rowKey: string, clinicId: string): Promise<{ day: string; customerId: string | null }> {
  const gone = () => new PayoutError("That row isn't on the sheet any more. Reload.", 404);
  const elsewhere = () => new PayoutError("That payment isn't this clinic's.", 409);
  const paidHere = async (where: Prisma.PayoutLineWhereInput) => (await prisma.payoutLine.count({ where: { ...where, run: { clinicId } } })) > 0;
  const id = rowKey.slice(rowKey.indexOf(":") + 1);
  if (rowKey.startsWith("charge:")) {
    const c = await prisma.charge.findUnique({ where: { id }, select: { customerId: true, createdAt: true, clinicId: true, status: true, customer: { select: { clinicId: true } } } });
    if (!c || !PAID.includes(c.status)) throw gone();
    // Where the patient was when they paid (they may have moved since), or a run of this clinic paid it.
    if (paidAt(await clinicMoves(), c, c.createdAt) !== clinicId && !(await paidHere({ chargeId: id }))) throw elsewhere();
    return { day: dayOf(c.createdAt), customerId: c.customerId };
  }
  if (rowKey.startsWith("carecredit:")) {
    const c = await prisma.careCredit.findUnique({ where: { id }, select: { customerId: true, collectedOn: true, clinicId: true, customer: { select: { clinicId: true } } } });
    if (!c) throw gone();
    if (paidAt(await clinicMoves(), c, c.collectedOn) !== clinicId && !(await paidHere({ careCreditId: id }))) throw elsewhere();
    return { day: dayOf(c.collectedOn), customerId: c.customerId };
  }
  if (rowKey.startsWith("outside:")) {
    const o = await prisma.outsidePayment.findUnique({ where: { id }, select: { customerId: true, collectedOn: true, clinicId: true } });
    if (!o) throw gone();
    if (o.clinicId !== clinicId && !(await paidHere({ outsidePaymentId: id }))) throw elsewhere();
    return { day: dayOf(o.collectedOn), customerId: o.customerId };
  }
  if (rowKey.startsWith("adjustment:")) {
    const a = await prisma.payoutAdjustment.findFirst({ where: { id, deletedAt: null }, select: { occurredOn: true, clinicId: true } });
    if (!a) throw gone();
    if (a.clinicId !== clinicId) throw elsewhere();
    return { day: dayOf(a.occurredOn), customerId: null };
  }
  throw new PayoutError("Only payments and rows you added take values.", 400);
}

/** Set (or clear) one value. A money value that changes the due can't change once a settled run paid it. */
export async function saveCell(input: { columnId: string; rowKey: string; clinicId: string; value: string | null }, actor: Actor): Promise<string | null> {
  if (!isEditableRow(input.rowKey)) throw new PayoutError("Only payments and rows you added take values.", 400);
  const col = await prisma.payoutSheetColumn.findFirst({ where: { id: input.columnId, archivedAt: null } });
  if (!col) throw new PayoutError("That column was removed.", 404);
  const view = columnView(col);
  const value = cleanValue(view, input.value);
  const facts = await rowFacts(input.rowKey, input.clinicId);
  const occurredOn = periodBounds(facts.day, facts.day).from;
  const changesDue = view.type === "money" && view.effect !== "none";
  const where = { columnId_rowKey: { columnId: col.id, rowKey: input.rowKey } };
  const before = await prisma.$transaction(async (tx) => {
    // Settling takes the same lock, so a value can't change between its check and the payout.
    await lockSheet(tx, input.clinicId);
    if (changesDue && (await settledKeys([`cell:${col.id}:${input.rowKey}`], tx)).size) {
      throw new PayoutError("A settled payout run already paid this value. Add a row for any change instead.", 409);
    }
    const prev = await tx.payoutSheetCell.findUnique({ where, select: { value: true, clinicId: true } });
    if (prev && prev.clinicId !== input.clinicId) throw new PayoutError("That value is on another clinic's sheet.", 409);
    if (value === null) {
      if (prev) await tx.payoutSheetCell.delete({ where });
    } else {
      await tx.payoutSheetCell.upsert({
        where,
        create: { columnId: col.id, rowKey: input.rowKey, clinicId: input.clinicId, occurredOn, customerId: facts.customerId, value, updatedById: actor.id },
        update: { value, updatedById: actor.id },
      });
    }
    return prev;
  });
  await audit(actor, input.clinicId, "payout_sheet.cell", "PayoutSheetColumn", col.id, {
    rowKey: input.rowKey,
    type: view.type,
    // Amounts and numbers are money records; free text and choices aren't copied into the log.
    ...(view.type === "money" || view.type === "number" || view.type === "checkbox" || view.type === "date" ? { from: before?.value ?? null, to: value } : { changed: true }),
    changesDue,
  });
  return value;
}

export async function createColumn(input: { label: string; type: string; options?: string[]; effect?: string; inReports?: boolean }, actor: Actor): Promise<SheetColumn> {
  const label = input.label.trim().slice(0, 60);
  if (!label) throw new PayoutError("Name the column.", 400);
  if (!isColumnType(input.type)) throw new PayoutError("Pick a type.", 400);
  if ((await prisma.payoutSheetColumn.count({ where: { archivedAt: null } })) >= MAX_COLUMNS) throw new PayoutError(`At most ${MAX_COLUMNS} columns.`, 409);
  const options = input.type === "select" ? Array.from(new Set((input.options ?? []).map((o) => o.trim().slice(0, 40)).filter(Boolean))).slice(0, 30) : [];
  if (input.type === "select" && !options.length) throw new PayoutError("Add at least one choice.", 400);
  const effect = input.type === "money" && (input.effect === "add" || input.effect === "subtract") ? input.effect : "none";
  const position = ((await prisma.payoutSheetColumn.aggregate({ _max: { position: true } }))._max.position ?? 0) + 1;
  const col = await prisma.payoutSheetColumn.create({
    data: { label, type: input.type, options: options.length ? options : undefined, effect, inReports: !!input.inReports, position, createdById: actor.id },
  });
  await audit(actor, null, "payout_sheet.column_create", "PayoutSheetColumn", col.id, { label, type: input.type, effect, inReports: !!input.inReports });
  return columnView(col);
}

/** Rename, choices, Reports and order. Its type and what it does to the due don't change (they'd rewrite what was paid). */
export async function updateColumn(id: string, input: { label?: string; options?: string[]; inReports?: boolean; position?: number }, actor: Actor): Promise<SheetColumn> {
  const col = await prisma.payoutSheetColumn.findFirst({ where: { id, archivedAt: null } });
  if (!col) throw new PayoutError("That column was removed.", 404);
  const data: Record<string, unknown> = {};
  if (input.label !== undefined) {
    const label = input.label.trim().slice(0, 60);
    if (!label) throw new PayoutError("Name the column.", 400);
    data.label = label;
  }
  if (input.options !== undefined && col.type === "select") {
    const options = Array.from(new Set(input.options.map((o) => o.trim().slice(0, 40)).filter(Boolean))).slice(0, 30);
    if (!options.length) throw new PayoutError("Keep at least one choice.", 400);
    data.options = options;
  }
  if (input.inReports !== undefined) data.inReports = input.inReports;
  if (input.position !== undefined) data.position = Math.max(0, Math.min(10_000, Math.round(input.position)));
  const updated = await prisma.payoutSheetColumn.update({ where: { id }, data });
  await audit(actor, null, "payout_sheet.column_update", "PayoutSheetColumn", id, { changed: Object.keys(data) });
  return columnView(updated);
}

/**
 * Remove a column (kept, hidden). Values a settled run already paid stay
 * paid; any not yet on a settled run stop counting.
 */
export async function archiveColumn(id: string, actor: Actor): Promise<void> {
  const col = await prisma.payoutSheetColumn.findFirst({ where: { id, archivedAt: null } });
  if (!col) throw new PayoutError("That column was removed.", 404);
  await prisma.payoutSheetColumn.update({ where: { id }, data: { archivedAt: new Date() } });
  await audit(actor, null, "payout_sheet.column_remove", "PayoutSheetColumn", id, { label: col.label, type: col.type, effect: col.effect });
}

/** A row Lisa adds: money owed to the clinic (+) or by it (−) on a day, paid by the next run. */
export async function addRow(input: { clinicId: string; day: string; description: string; amountCents: number }, actor: Actor) {
  const description = input.description.trim().slice(0, 200);
  if (!description) throw new PayoutError("Say what it's for.", 400);
  if (!Number.isInteger(input.amountCents) || input.amountCents === 0 || Math.abs(input.amountCents) > 100_000_000) throw new PayoutError("Enter an amount (+ owed to the clinic, − owed by it).", 400);
  const clinic = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true } });
  if (!clinic) throw new PayoutError("No such clinic.", 404);
  await checkRowDay(prisma, input.clinicId, input.day);
  if (!clinic) throw new PayoutError("No such clinic.", 404);
  const row = await prisma.payoutAdjustment.create({
    data: { clinicId: input.clinicId, occurredOn: periodBounds(input.day, input.day).from, description, amountCents: input.amountCents, createdById: actor.id },
  });
  await audit(actor, input.clinicId, "payout_sheet.row_add", "PayoutAdjustment", row.id, { amountCents: input.amountCents, day: input.day });
  return row;
}

/** A row Lisa added, in a transaction under the clinic's lock: refused once a settled run paid it or a value on it. */
async function lockedRow(tx: Db, id: string) {
  const row = await tx.payoutAdjustment.findFirst({ where: { id, deletedAt: null } });
  if (!row) throw new PayoutError("That row was removed.", 404);
  await lockSheet(tx, row.clinicId);
  const cells = await tx.payoutSheetCell.findMany({ where: { rowKey: `adjustment:${id}` }, select: { columnId: true } });
  if ((await settledKeys([`adjustment:${id}`, ...cells.map((c) => `cell:${c.columnId}:adjustment:${id}`)], tx)).size) {
    throw new PayoutError("A settled payout run already paid this row. Add another row for any change.", 409);
  }
  return row;
}

export async function updateRow(id: string, input: { day?: string; description?: string; amountCents?: number }, actor: Actor) {
  const data: Record<string, unknown> = {};
  if (input.description !== undefined) {
    const d = input.description.trim().slice(0, 200);
    if (!d) throw new PayoutError("Say what it's for.", 400);
    data.description = d;
  }
  if (input.amountCents !== undefined) {
    if (!Number.isInteger(input.amountCents) || input.amountCents === 0 || Math.abs(input.amountCents) > 100_000_000) throw new PayoutError("Enter an amount.", 400);
    data.amountCents = input.amountCents;
  }
  if (input.day !== undefined) data.occurredOn = periodBounds(input.day, input.day).from;
  const row = await prisma.$transaction(async (tx) => {
    const r = await lockedRow(tx, id);
    if (input.day !== undefined) await checkRowDay(tx, r.clinicId, input.day);
    await tx.payoutAdjustment.update({ where: { id }, data });
    // Values on the row follow its day.
    if (data.occurredOn) await tx.payoutSheetCell.updateMany({ where: { rowKey: `adjustment:${id}` }, data: { occurredOn: data.occurredOn as Date } });
    return r;
  });
  await audit(actor, row.clinicId, "payout_sheet.row_update", "PayoutAdjustment", id, { changed: Object.keys(data), fromCents: row.amountCents, toCents: input.amountCents ?? row.amountCents });
}

/** Remove a row Lisa added, with the values in her columns on it (they'd otherwise still be paid, on no row). */
export async function deleteRow(id: string, actor: Actor) {
  const { row, values } = await prisma.$transaction(async (tx) => {
    const r = await lockedRow(tx, id);
    const gone = await tx.payoutSheetCell.deleteMany({ where: { rowKey: `adjustment:${id}` } });
    await tx.payoutAdjustment.update({ where: { id }, data: { deletedAt: new Date() } });
    return { row: r, values: gone.count };
  });
  await audit(actor, row.clinicId, "payout_sheet.row_delete", "PayoutAdjustment", id, { amountCents: row.amountCents, valuesRemoved: values });
}

export type ColumnTotals = { column: SheetColumn; byClinic: Map<string, number> };

/**
 * Reports: each column shown in Reports, summed per clinic over a window
 * (money in cents, numbers as numbers, checkboxes counted).
 */
export async function sheetTotals(from: Date | null, to: Date | null, clinicId?: string | null, customerIds?: Set<string> | null): Promise<ColumnTotals[]> {
  const columns = (await activeColumns()).filter((c) => c.inReports && (c.type === "money" || c.type === "number" || c.type === "checkbox"));
  if (!columns.length) return [];
  const cells = await prisma.payoutSheetCell.findMany({
    where: {
      columnId: { in: columns.map((c) => c.id) },
      ...(clinicId ? { clinicId } : {}),
      // An implementor filter: that implementor's patients' payments.
      ...(customerIds ? { customerId: { in: [...customerIds] } } : {}),
      ...(from || to ? { occurredOn: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    },
    select: { columnId: true, clinicId: true, value: true },
  });
  return columns.map((column) => {
    const byClinic = new Map<string, number>();
    for (const c of cells) {
      if (c.columnId !== column.id) continue;
      const v = column.type === "checkbox" ? (c.value === "true" ? 1 : 0) : Number(c.value);
      if (Number.isFinite(v)) byClinic.set(c.clinicId, (byClinic.get(c.clinicId) ?? 0) + v);
    }
    return { column, byClinic };
  });
}

export { dueEffect };

/** What each sheet line is for: the row's own words, or the column's name (run statements and CSVs). */
export async function sheetLineNotes(lineKeys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const adjIds = lineKeys.flatMap((k) => (k.startsWith("adjustment:") ? [k.slice(11)] : []));
  const cols = new Map(lineKeys.flatMap((k) => (k.startsWith("cell:") && splitCellKey(k) ? [[k, splitCellKey(k)!.columnId] as const] : [])));
  const [adjustments, columns] = await Promise.all([
    adjIds.length ? prisma.payoutAdjustment.findMany({ where: { id: { in: adjIds } }, select: { id: true, description: true } }) : [],
    cols.size ? prisma.payoutSheetColumn.findMany({ where: { id: { in: [...new Set(cols.values())] } }, select: { id: true, label: true } }) : [],
  ]);
  for (const a of adjustments) out.set(`adjustment:${a.id}`, a.description);
  const labels = new Map(columns.map((c) => [c.id, c.label]));
  for (const [key, col] of cols) out.set(key, labels.get(col) ?? "Sheet");
  return out;
}
