/**
 * The payouts sheet's database side (sheet.ts has the rules): the lines it
 * adds to payout runs, the grid's data for a clinic and month, saving values,
 * columns and rows, and the totals Reports shows. Every change is one
 * payout_sheet.* audit row (no patient names or amounts typed as text).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { PayoutError } from "./errors";
import { adjustmentLine, periodBounds, type PayoutLineDraft } from "./rules";
import { cleanValue, columnView, dueEffect, isColumnType, MAX_COLUMNS, rowKeyOf, type SheetColumn } from "./sheet";

/**
 * The sheet's lines for a clinic between two instants: rows Lisa added and
 * values in money columns that change the due. computeRunLines takes the
 * ones no other run holds.
 */
export async function sheetLines(clinicId: string, from: Date, to: Date): Promise<PayoutLineDraft[]> {
  const [adjustments, cells] = await Promise.all([
    prisma.payoutAdjustment.findMany({ where: { clinicId, deletedAt: null, occurredOn: { gte: from, lt: to } }, select: { id: true, occurredOn: true, amountCents: true } }),
    prisma.payoutSheetCell.findMany({
      where: { clinicId, occurredOn: { gte: from, lt: to }, column: { type: "money", effect: { in: ["add", "subtract"] }, archivedAt: null } },
      select: { columnId: true, rowKey: true, occurredOn: true, customerId: true, value: true, column: { select: { effect: true } } },
    }),
  ]);
  const out: PayoutLineDraft[] = [];
  for (const a of adjustments) if (a.amountCents) out.push(adjustmentLine({ lineKey: `adjustment:${a.id}`, occurredOn: a.occurredOn, cents: a.amountCents }));
  for (const c of cells) {
    const cents = dueEffect(c.column.effect, c.value);
    if (cents) out.push(adjustmentLine({ lineKey: `cell:${c.columnId}:${c.rowKey}`, occurredOn: c.occurredOn, cents, customerId: c.customerId }));
  }
  return out;
}

/** Line keys a settled run holds (their values can't change any more). */
export async function settledKeys(keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await prisma.payoutLine.findMany({ where: { lineKey: { in: keys }, run: { status: { in: ["paid", "invoiced", "closed"] } } }, select: { lineKey: true } });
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

/**
 * The day and patient a row is for, from its own record when it has one (a
 * payment or a row Lisa added); the grid's are used only for the rest
 * (refund and fee lines). The day decides which run pays a money value.
 */
async function rowFacts(rowKey: string, clinicId: string, given: { day: string; customerId: string | null }): Promise<{ day: string; customerId: string | null }> {
  const at = rowKey.indexOf(":");
  const kind = at > 0 ? rowKey.slice(0, at) : "";
  const id = at > 0 ? rowKey.slice(at + 1) : "";
  const gone = () => new PayoutError("That row isn't on the sheet any more. Reload.", 404);
  if (kind === "charge") {
    const c = await prisma.charge.findUnique({ where: { id }, select: { customerId: true, createdAt: true } });
    if (!c) throw gone();
    return { day: dayOf(c.createdAt), customerId: c.customerId };
  }
  if (kind === "carecredit") {
    const c = await prisma.careCredit.findUnique({ where: { id }, select: { customerId: true, collectedOn: true } });
    if (!c) throw gone();
    return { day: dayOf(c.collectedOn), customerId: c.customerId };
  }
  if (kind === "outside") {
    const o = await prisma.outsidePayment.findUnique({ where: { id }, select: { customerId: true, collectedOn: true } });
    if (!o) throw gone();
    return { day: dayOf(o.collectedOn), customerId: o.customerId };
  }
  if (kind === "adjustment") {
    const a = await prisma.payoutAdjustment.findFirst({ where: { id, clinicId, deletedAt: null }, select: { occurredOn: true } });
    if (!a) throw gone();
    return { day: dayOf(a.occurredOn), customerId: null };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(given.day)) throw new PayoutError("That row has no day.", 400);
  return given;
}

/** Set (or clear) one value. A money value that changes the due can't change once a settled run paid it. */
export async function saveCell(
  input: { columnId: string; rowKey: string; clinicId: string; day: string; customerId: string | null; value: string | null },
  actor: Actor,
): Promise<string | null> {
  const col = await prisma.payoutSheetColumn.findFirst({ where: { id: input.columnId, archivedAt: null } });
  if (!col) throw new PayoutError("That column was removed.", 404);
  const view = columnView(col);
  const value = cleanValue(view, input.value);
  if (view.type === "money" && view.effect !== "none" && (await settledKeys([`cell:${col.id}:${input.rowKey}`])).size) {
    throw new PayoutError("A settled payout run already paid this value. Add a row for any change instead.", 409);
  }
  const facts = await rowFacts(input.rowKey, input.clinicId, { day: input.day, customerId: input.customerId });
  const occurredOn = periodBounds(facts.day, facts.day).from;
  const where = { columnId_rowKey: { columnId: col.id, rowKey: input.rowKey } };
  const before = await prisma.payoutSheetCell.findUnique({ where, select: { value: true } });
  if (value === null) {
    if (before) await prisma.payoutSheetCell.delete({ where });
  } else {
    await prisma.payoutSheetCell.upsert({
      where,
      create: { columnId: col.id, rowKey: input.rowKey, clinicId: input.clinicId, occurredOn, customerId: facts.customerId, value, updatedById: actor.id },
      update: { value, updatedById: actor.id, clinicId: input.clinicId, occurredOn, customerId: facts.customerId },
    });
  }
  await audit(actor, input.clinicId, "payout_sheet.cell", "PayoutSheetColumn", col.id, {
    rowKey: input.rowKey,
    type: view.type,
    // Amounts and numbers are money records; free text and choices aren't copied into the log.
    ...(view.type === "money" || view.type === "number" || view.type === "checkbox" || view.type === "date" ? { from: before?.value ?? null, to: value } : { changed: true }),
    changesDue: view.type === "money" && view.effect !== "none",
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.day)) throw new PayoutError("Pick a day.", 400);
  const clinic = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true } });
  if (!clinic) throw new PayoutError("No such clinic.", 404);
  const row = await prisma.payoutAdjustment.create({
    data: { clinicId: input.clinicId, occurredOn: periodBounds(input.day, input.day).from, description, amountCents: input.amountCents, createdById: actor.id },
  });
  await audit(actor, input.clinicId, "payout_sheet.row_add", "PayoutAdjustment", row.id, { amountCents: input.amountCents, day: input.day });
  return row;
}

async function editableRow(id: string) {
  const row = await prisma.payoutAdjustment.findFirst({ where: { id, deletedAt: null } });
  if (!row) throw new PayoutError("That row was removed.", 404);
  if ((await settledKeys([`adjustment:${id}`])).size) throw new PayoutError("A settled payout run already paid this row. Add another row for any change.", 409);
  return row;
}

export async function updateRow(id: string, input: { day?: string; description?: string; amountCents?: number }, actor: Actor) {
  const row = await editableRow(id);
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
  if (input.day !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.day)) throw new PayoutError("Pick a day.", 400);
    data.occurredOn = periodBounds(input.day, input.day).from;
  }
  await prisma.payoutAdjustment.update({ where: { id }, data });
  await audit(actor, row.clinicId, "payout_sheet.row_update", "PayoutAdjustment", id, { changed: Object.keys(data), fromCents: row.amountCents, toCents: input.amountCents ?? row.amountCents });
}

export async function deleteRow(id: string, actor: Actor) {
  const row = await editableRow(id);
  await prisma.payoutAdjustment.update({ where: { id }, data: { deletedAt: new Date() } });
  await audit(actor, row.clinicId, "payout_sheet.row_delete", "PayoutAdjustment", id, { amountCents: row.amountCents });
}

export type ColumnTotals = { column: SheetColumn; byClinic: Map<string, number> };

/**
 * Reports: each column shown in Reports, summed per clinic over a window
 * (money in cents, numbers as numbers, checkboxes counted).
 */
export async function sheetTotals(from: Date | null, to: Date | null, clinicId?: string | null): Promise<ColumnTotals[]> {
  const columns = (await activeColumns()).filter((c) => c.inReports && (c.type === "money" || c.type === "number" || c.type === "checkbox"));
  if (!columns.length) return [];
  const cells = await prisma.payoutSheetCell.findMany({
    where: {
      columnId: { in: columns.map((c) => c.id) },
      ...(clinicId ? { clinicId } : {}),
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
