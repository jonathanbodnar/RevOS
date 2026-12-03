/**
 * Google Sheet sync, server side: the per-clinic sync key, the API guard,
 * and the two halves of a sync (docs/sheet-sync.md).
 *
 *  - Push: rows a person added or edited in the sheet. A row is matched to a
 *    lead by its RevOS ID, else by phone, else it starts a new lead through
 *    the import pipeline (importRows), so it starts exactly like a file
 *    import. On an existing lead the sheet fills blanks, records new notes as
 *    history, and changes the status only when a person changed the Status
 *    cell. "Do not call" always sticks and is never undone from the sheet.
 *  - Pull: leads the desk changed since the sheet's cursor, in the sheet's
 *    words. Writing down what the sheet now shows (Lead.sheetStatus) never
 *    moves Lead.updatedAt, so a pull doesn't trigger the next pull.
 *
 * Audit rows carry counts and ids only, never names, phones or notes.
 */
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma } from "../prisma";
import { decryptField, encryptField, isDecryptFailure } from "../encryption";
import { logAudit } from "../audit";
import { clientIp, createRateLimiter } from "../rate-limit";
import { loadRules } from "./access";
import { hashConnectToken, newConnectToken } from "./connect-link";
import { MAX_NOTE_LENGTH, normalizeRecord, parsePhone, type ImportRow } from "./import";
import { importRows, initialStageFields } from "./import-server";
import { mmdd } from "./outcomes";
import type { CallRulesConfig } from "./rules";
import { TALK } from "./stages";
import { readStatus, sameStatus, type SheetStyle } from "./status-text";
import { dayInTz } from "./time";
import {
  emptyPushCounts,
  EVER_BOOKED_STAGES,
  initials,
  isSheetStyle,
  isWellFormedSheetKey,
  MAX_PULL_NOTES,
  noteLines,
  parseSheetWhen,
  PULL_DEFAULT_LIMIT,
  PULL_MAX_LIMIT,
  pullStatus,
  PushRowSchema,
  SHEET_KEY_PREFIX,
  sheetDateTime,
  sheetNoteLine,
  sheetWallTime,
  type PulledLead,
  type PushBody,
  type PushCounts,
  type PushRow,
  type PushRowResult,
} from "./sheet-sync";

// ── Keys ────────────────────────────────────────────────────────────────────

/** "rvs_" + 32 random bytes, base64url. Shown once; only its sha256 is stored. */
export function newSheetKey(): string {
  return SHEET_KEY_PREFIX + newConnectToken();
}

export function hashSheetKey(key: string): string {
  return hashConnectToken(key);
}

export type SheetSyncView = {
  id: string;
  state: "connected" | "revoked";
  /** Last 4 characters of the key. */
  tokenHint: string;
  style: SheetStyle;
  sheetName: string | null;
  sheetUrl: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastPushAt: string | null;
  lastPullAt: string | null;
  lastError: string | null;
  rowsLinked: number;
};

const VIEW_SELECT = {
  id: true,
  tokenHint: true,
  style: true,
  sheetName: true,
  sheetUrl: true,
  createdAt: true,
  revokedAt: true,
  lastPushAt: true,
  lastPullAt: true,
  lastError: true,
  rowsLinked: true,
} satisfies Prisma.ClinicSheetSyncSelect;

function toView(r: Prisma.ClinicSheetSyncGetPayload<{ select: typeof VIEW_SELECT }>): SheetSyncView {
  return {
    id: r.id,
    state: r.revokedAt ? "revoked" : "connected",
    tokenHint: r.tokenHint,
    style: isSheetStyle(r.style) ? r.style : "detailed",
    sheetName: r.sheetName,
    sheetUrl: r.sheetUrl,
    createdAt: r.createdAt.toISOString(),
    revokedAt: r.revokedAt?.toISOString() ?? null,
    lastPushAt: r.lastPushAt?.toISOString() ?? null,
    lastPullAt: r.lastPullAt?.toISOString() ?? null,
    lastError: r.lastError,
    rowsLinked: r.rowsLinked,
  };
}

/** The clinic's sheet sync for staff (never the key), or null when there's none. */
export async function sheetSyncView(clinicId: string): Promise<SheetSyncView | null> {
  const r = await prisma.clinicSheetSync.findUnique({ where: { clinicId }, select: VIEW_SELECT });
  return r ? toView(r) : null;
}

/**
 * Make the clinic's sync key. A clinic has one: a new key replaces the old
 * one on the same row, so the old key stops working at once. The sheet's
 * name, link and linked leads are kept.
 */
export async function createSheetSyncKey(input: {
  clinicId: string;
  createdById: string | null;
  style?: SheetStyle;
  now?: Date;
}): Promise<{ key: string; view: SheetSyncView; replaced: boolean }> {
  const now = input.now ?? new Date();
  const key = newSheetKey();
  const tokenHash = hashSheetKey(key);
  const tokenHint = key.slice(-4);
  const before = await prisma.clinicSheetSync.findUnique({ where: { clinicId: input.clinicId }, select: { revokedAt: true } });
  const row = await prisma.clinicSheetSync.upsert({
    where: { clinicId: input.clinicId },
    create: { clinicId: input.clinicId, tokenHash, tokenHint, createdById: input.createdById, style: input.style ?? "detailed" },
    update: {
      tokenHash,
      tokenHint,
      createdById: input.createdById,
      createdAt: now,
      revokedAt: null,
      lastError: null,
      ...(input.style ? { style: input.style } : {}),
    },
    select: VIEW_SELECT,
  });
  return { key, view: toView(row), replaced: !!before && !before.revokedAt };
}

/** Turn the clinic's key off. False when there was no live key. */
export async function revokeSheetSyncKey(clinicId: string, now = new Date()): Promise<boolean> {
  const r = await prisma.clinicSheetSync.updateMany({ where: { clinicId, revokedAt: null }, data: { revokedAt: now } });
  return r.count > 0;
}

/** Set which status words the sheet uses. False when the clinic has no sheet sync yet. */
export async function setSheetSyncStyle(clinicId: string, style: SheetStyle): Promise<boolean> {
  const r = await prisma.clinicSheetSync.updateMany({ where: { clinicId }, data: { style } });
  return r.count > 0;
}

/** Note a failure on the card ("Last error"). Best effort, plain words only. */
export async function recordSheetSyncError(syncId: string, message: string): Promise<void> {
  try {
    await prisma.clinicSheetSync.update({ where: { id: syncId }, data: { lastError: message.slice(0, 300) } });
  } catch (e) {
    console.error("[sheet-sync] could not record the error", e);
  }
}

// ── API guard (Authorization: Bearer <key>) ────────────────────────────────

export const BAD_KEY_MESSAGE =
  "This sync key isn't valid or was turned off. Make a new key on the clinic's Import tab in RevOS, then use RevOS → Connect in the sheet.";
export const TOO_MANY_MESSAGE = "Too many syncs in a few minutes. Wait a few minutes and try again.";

/** Per key: a full first sync of a 4,000-row sheet is about 15 requests. */
export const SHEET_KEY_LIMIT = { max: 120, windowMs: 10 * 60_000 };
/**
 * Per address, before the key is looked up. Apps Script calls come from
 * Google's shared addresses, so this is generous; keys are 256 random bits,
 * so it only stops hammering.
 */
export const SHEET_IP_LIMIT = { max: 1200, windowMs: 10 * 60_000 };

let keyHits = createRateLimiter(SHEET_KEY_LIMIT.max, SHEET_KEY_LIMIT.windowMs);
let ipHits = createRateLimiter(SHEET_IP_LIMIT.max, SHEET_IP_LIMIT.windowMs);
/** A turned-off key keeps calling every 5 minutes; its denial is logged once an hour. */
const deniedLoggedAt = new Map<string, number>();

/** For tests. */
export function resetSheetSyncLimits(): void {
  keyHits = createRateLimiter(SHEET_KEY_LIMIT.max, SHEET_KEY_LIMIT.windowMs);
  ipHits = createRateLimiter(SHEET_IP_LIMIT.max, SHEET_IP_LIMIT.windowMs);
  deniedLoggedAt.clear();
}

export type SheetSyncAuth = {
  sync: { id: string; clinicId: string; style: SheetStyle };
  clinic: { id: string; name: string };
};

function apiError(status: number, error: string) {
  return { error: NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } }) };
}

async function logDenied(sync: { id: string; clinicId: string }, reason: "revoked" | "rate_limited") {
  const k = `${sync.id}:${reason}`;
  const last = deniedLoggedAt.get(k) ?? 0;
  if (Date.now() - last < 60 * 60_000) return;
  deniedLoggedAt.set(k, Date.now());
  await logAudit({
    actorRole: "SHEET_SYNC",
    clinicId: sync.clinicId,
    action: "sheet_sync.denied",
    targetType: "ClinicSheetSync",
    targetId: sync.id,
    metadata: { reason },
  });
}

/**
 * Guard for /api/sheet-sync/v1/…: a live key for an active clinic, under its
 * rate limit. 401 for a missing, made-up or turned-off key (same message for
 * all three), 429 when over a limit. The key itself is never logged.
 */
export async function requireSheetSyncApi(req: Request): Promise<SheetSyncAuth | { error: NextResponse }> {
  if (ipHits.hit(`ip:${clientIp(req)}`) > SHEET_IP_LIMIT.max) return apiError(429, TOO_MANY_MESSAGE);
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  // Malformed keys never reach the database.
  if (!m || !isWellFormedSheetKey(m[1])) return apiError(401, BAD_KEY_MESSAGE);
  const row = await prisma.clinicSheetSync.findUnique({
    where: { tokenHash: hashSheetKey(m[1]) },
    select: { id: true, clinicId: true, style: true, revokedAt: true, clinic: { select: { id: true, name: true, isActive: true } } },
  });
  if (!row || !row.clinic?.isActive) return apiError(401, BAD_KEY_MESSAGE);
  if (row.revokedAt) {
    await logDenied(row, "revoked");
    return apiError(401, BAD_KEY_MESSAGE);
  }
  if (keyHits.hit(row.id) > SHEET_KEY_LIMIT.max) {
    await logDenied(row, "rate_limited");
    return apiError(429, TOO_MANY_MESSAGE);
  }
  return {
    sync: { id: row.id, clinicId: row.clinicId, style: isSheetStyle(row.style) ? row.style : "detailed" },
    clinic: { id: row.clinic.id, name: row.clinic.name },
  };
}

/** How many of the clinic's leads are linked to a sheet row (for the card). */
async function linkedCount(clinicId: string): Promise<number> {
  return prisma.lead.count({ where: { clinicId, sheetSyncedAt: { not: null } } });
}

// ── Push ────────────────────────────────────────────────────────────────────

const PUSH_LEAD_SELECT = {
  id: true,
  phone: true,
  firstName: true,
  lastName: true,
  email: true,
  externalId: true,
  stage: true,
  attempts: true,
  lostReason: true,
  callbackReason: true,
  bookedVia: true,
  lastCalledAt: true,
  apptAt: true,
  callbackAt: true,
  sheetStatus: true,
  sheetSyncedAt: true,
} satisfies Prisma.LeadSelect;
type PushLead = Prisma.LeadGetPayload<{ select: typeof PUSH_LEAD_SELECT }>;

type PushItem = { row: PushRow; phones: string[]; norm: ImportRow | null };

/** Same minute (sheet cells hold minutes). */
function sameMinute(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return a === b;
  return Math.floor(a.getTime() / 60_000) === Math.floor(b.getTime() / 60_000);
}

function rowNumberOf(raw: unknown): number {
  const n = raw && typeof raw === "object" ? (raw as { row?: unknown }).row : undefined;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/** User id → name, for initials. */
async function userNames(ids: (string | null)[]): Promise<Map<string, string | null>> {
  const want = Array.from(new Set(ids.filter((x): x is string => !!x)));
  if (!want.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: want } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

/**
 * Lines each lead's notes already hold, so an edited Notes cell adds only
 * what's new: earlier sheet notes line by line, and desk notes both as typed
 * and the way a pull writes them into the cell ("12/3 JW: text").
 */
async function knownNoteLines(leadIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!leadIds.length) return out;
  const acts = await prisma.leadActivity.findMany({
    where: { leadId: { in: leadIds }, note: { not: null }, kind: { not: "import" } },
    select: { leadId: true, kind: true, userId: true, day: true, note: true },
  });
  const names = await userNames(acts.map((a) => a.userId));
  for (const a of acts) {
    const text = decryptField(a.note);
    if (!text || isDecryptFailure(text)) continue;
    const set = out.get(a.leadId) ?? new Set<string>();
    for (const l of noteLines(text)) set.add(l);
    if (a.kind !== "sheet") {
      set.add(sheetNoteLine({ day: mmdd(a.day), by: initials(a.userId ? names.get(a.userId) : null), text }));
    }
    out.set(a.leadId, set);
  }
  return out;
}

/**
 * Write one push (≤ 500 rows) into the clinic's leads. Rows are checked one
 * by one: a bad row is reported and the rest still sync.
 */
export async function pushRows(input: {
  sync: { id: string; clinicId: string; style: SheetStyle };
  body: PushBody;
  now?: Date;
  rules?: CallRulesConfig;
}): Promise<{ rows: PushRowResult[]; counts: PushCounts; importId: string | null }> {
  const { sync, body } = input;
  const clinicId = sync.clinicId;
  const now = input.now ?? new Date();
  const counts = emptyPushCounts();
  counts.received = body.rows.length;
  const results: PushRowResult[] = [];

  const items: PushItem[] = [];
  body.rows.forEach((raw, i) => {
    const parsed = PushRowSchema.safeParse(raw);
    if (!parsed.success) {
      counts.invalid++;
      results.push({ row: rowNumberOf(raw), leadId: null, created: false, error: "invalid" });
      return;
    }
    const row = parsed.data;
    const cells = row.phones.map((p) => String(p));
    const phones = Array.from(new Set(cells.map((p) => parsePhone(p)).filter((p): p is string => !!p)));
    // Names, email and id are tidied the way a CRM record is (import.ts).
    const norm = normalizeRecord(
      {
        phones: cells,
        firstName: row.firstName,
        lastName: row.lastName,
        email: row.email,
        externalId: row.externalId,
        status: row.status,
        note: row.notes,
      },
      i,
    );
    if (norm) {
      // Leads keep the sheet's order, like a file import.
      norm.index = Math.min(row.row, 1_000_000);
      norm.lastCalledDay = sheetWallTime(row.lastCalled)?.slice(0, 10) ?? null;
      norm.appointment = sheetWallTime(row.appointment);
    }
    if (!phones.length && !row.leadId) {
      counts.noPhone++;
      results.push({ row: row.row, leadId: null, created: false, error: "no_phone" });
      return;
    }
    items.push({ row, phones, norm });
  });

  let importId: string | null = null;
  if (items.length) {
    const rules = input.rules ?? (await loadRules(clinicId));
    importId = await writePush({ sync, body, items, results, counts, now, rules });
  }

  await prisma.clinicSheetSync.update({
    where: { id: sync.id },
    data: {
      lastPushAt: now,
      lastError: null,
      rowsLinked: await linkedCount(clinicId),
      ...(body.sheetName ? { sheetName: body.sheetName } : {}),
      ...(body.sheetUrl ? { sheetUrl: body.sheetUrl } : {}),
      ...(body.style ? { style: body.style } : {}),
    },
  });
  results.sort((a, b) => a.row - b.row);
  return { rows: results, counts, importId };
}

async function writePush(args: {
  sync: { id: string; clinicId: string };
  body: PushBody;
  items: PushItem[];
  results: PushRowResult[];
  counts: PushCounts;
  now: Date;
  rules: CallRulesConfig;
}): Promise<string | null> {
  const { sync, body, items, results, counts, now, rules } = args;
  const clinicId = sync.clinicId;
  const tz = rules.timezone;
  const today = dayInTz(now, tz);

  const ids = items.map((it) => it.row.leadId).filter((x): x is string => !!x);
  const phones = items.flatMap((it) => it.phones);
  const found = await prisma.lead.findMany({
    where: {
      clinicId,
      OR: [...(ids.length ? [{ id: { in: ids } }] : []), ...(phones.length ? [{ phone: { in: phones } }] : [])],
    },
    select: PUSH_LEAD_SELECT,
  });
  const byId = new Map<string, PushLead>(found.map((l) => [l.id, l]));
  const byPhone = new Map<string, PushLead>(found.map((l) => [l.phone, l]));
  // RevOS ID first (it must be this clinic's lead), then each phone in column
  // order. The ID counts only while the row still has that lead's phone (or
  // no phone at all): a copied row carries the hidden ID but is someone else.
  const resolve = (it: PushItem): PushLead | null => {
    const lead = it.row.leadId ? byId.get(it.row.leadId) : undefined;
    if (lead && (!it.phones.length || it.phones.includes(lead.phone))) return lead;
    return it.phones.map((p) => byPhone.get(p)).find((l) => !!l) ?? null;
  };

  // New people start exactly like a file import (stage from the status words,
  // patients as Showed, Do not call), recorded as a "sheet" import.
  const toCreate = items.filter((it) => !resolve(it) && it.norm);
  const createdIds = new Set<string>();
  let importId: string | null = null;
  if (toCreate.length) {
    const imp = await prisma.leadImport.create({
      data: { clinicId, source: "sheet", fileName: (body.sheetName || "Google Sheet").slice(0, 200), via: "sheet", status: "running" },
      select: { id: true, createdAt: true },
    });
    importId = imp.id;
    await importRows(
      {
        clinicId,
        importId: imp.id,
        importStartedAt: imp.createdAt,
        source: "sheet",
        consentSource: "import:sheet",
        actorId: null,
        options: { consentAll: false, updateStatuses: false, priorityMapped: false, guessStages: true },
        now,
        rules,
      },
      toCreate.map((it) => it.norm!),
    );
    await prisma.leadImport.update({ where: { id: imp.id }, data: { status: "done", finishedAt: now } });
    const made = await prisma.lead.findMany({
      where: { clinicId, phone: { in: toCreate.map((it) => it.norm!.phone) } },
      select: PUSH_LEAD_SELECT,
    });
    for (const l of made) {
      if (!byPhone.has(l.phone)) createdIds.add(l.id);
      byPhone.set(l.phone, l);
      byId.set(l.id, l);
    }
  }

  const noteLeads = items
    .filter((it) => it.row.notesEdited && noteLines(it.row.notes).length)
    .map((it) => resolve(it)?.id)
    .filter((x): x is string => !!x);
  const known = await knownNoteLines(Array.from(new Set(noteLeads)));

  const activities: Prisma.LeadActivityCreateManyInput[] = [];
  const act = (leadId: string, outcome: "status" | "note" | "appt" | "callback", note: string | null, scheduledAt?: Date) =>
    activities.push({
      leadId,
      clinicId,
      userId: null,
      // Keep entries in the sheet's order.
      at: new Date(now.getTime() + activities.length),
      day: today,
      kind: "sheet",
      outcome,
      note: note ? encryptField(note) : null,
      scheduledAt: scheduledAt ?? null,
    });

  const linkedNow = new Set<string>();
  for (const it of items) {
    const lead = resolve(it);
    if (!lead) {
      counts.noPhone++;
      results.push({ row: it.row.row, leadId: null, created: false, error: "no_phone" });
      continue;
    }
    const text = it.row.status ?? "";
    const data: Prisma.LeadUncheckedUpdateInput = { sheetStatus: text, sheetSyncedAt: now };

    if (createdIds.has(lead.id)) {
      // Started by importRows just now; only a call-back time is left to add.
      const cb = lead.stage === "nurture" ? parseSheetWhen(it.row.callback, tz) : null;
      if (cb) Object.assign(data, { callbackAt: cb, nextDueDay: dayInTz(cb, tz) });
      await prisma.lead.update({ where: { id: lead.id }, data });
      Object.assign(lead, data);
      createdIds.delete(lead.id);
      linkedNow.add(lead.id);
      counts.created++;
      results.push({ row: it.row.row, leadId: lead.id, created: true });
      continue;
    }

    const firstLink = !lead.sheetSyncedAt && !linkedNow.has(lead.id);
    let changed = false;
    if (it.norm) {
      for (const k of ["firstName", "lastName", "email", "externalId"] as const) {
        if (!lead[k] && it.norm[k]) {
          data[k] = it.norm[k];
          changed = true;
        }
      }
    }

    // Status. Never out of "Do not call"; always into it. Otherwise only a
    // person's change to the Status cell, and never on the first link (the
    // desk's status wins and the next pull writes it into the sheet).
    let stage = lead.stage;
    const read = readStatus(text);
    if (lead.stage !== "dnc") {
      if (read.stage === "dnc") {
        Object.assign(data, { stage: "dnc", nextDueDay: null, callbackAt: null });
        stage = "dnc";
        counts.dnc++;
      } else if (
        !firstLink &&
        it.row.statusEdited !== false &&
        text.trim() &&
        text !== (lead.sheetStatus ?? "") &&
        !sameStatus(text, lead)
      ) {
        const lastDay = lead.lastCalledAt ? dayInTz(lead.lastCalledAt, tz) : null;
        Object.assign(data, initialStageFields(read.stage, lastDay, today, rules, read));
        if (read.stage !== "nurture") data.callbackAt = null;
        stage = read.stage;
      }
    }
    if (stage !== lead.stage) {
      counts.statusChanges++;
      changed = true;
      act(lead.id, "status", `Sheet: ${text.trim()}`.slice(0, 300));
    }

    // Appointment and call-back cells count only for booked / call-back
    // leads. On the first link they only fill a blank.
    const appt = stage === "booked" ? parseSheetWhen(it.row.appointment, tz) : null;
    if (appt && (firstLink ? !lead.apptAt : it.row.appointmentEdited !== false) && !sameMinute(appt, lead.apptAt)) {
      Object.assign(data, { apptAt: appt, confirm48Day: null, confirm24Day: null, confirmDayOfDay: null, confirmedAt: null });
      act(lead.id, "appt", null, appt);
      changed = true;
    }
    const cb = stage === "nurture" ? parseSheetWhen(it.row.callback, tz) : null;
    if (cb && (firstLink ? !lead.callbackAt : it.row.callbackEdited !== false) && !sameMinute(cb, lead.callbackAt)) {
      Object.assign(data, { callbackAt: cb, nextDueDay: dayInTz(cb, tz) });
      act(lead.id, "callback", null, cb);
      changed = true;
    }

    // Notes: only the lines this lead doesn't already have, as history (the
    // desk's own running note is left alone).
    if (it.row.notesEdited) {
      const seen = known.get(lead.id) ?? new Set<string>();
      const fresh = noteLines(it.row.notes).filter((l) => !seen.has(l));
      if (fresh.length) {
        act(lead.id, "note", fresh.join("\n").slice(-MAX_NOTE_LENGTH));
        for (const l of fresh) seen.add(l);
        known.set(lead.id, seen);
        counts.notes++;
        changed = true;
      }
    }

    await prisma.lead.update({ where: { id: lead.id }, data });
    // Later rows for the same lead in this push see the new state.
    Object.assign(lead, data);
    if (firstLink) counts.linked++;
    if (changed) counts.updated++;
    linkedNow.add(lead.id);
    results.push({ row: it.row.row, leadId: lead.id, created: false });
  }

  if (activities.length) await prisma.leadActivity.createMany({ data: activities });
  return importId;
}

// ── Pull ────────────────────────────────────────────────────────────────────

/**
 * Where a pull got to: the last lead's updatedAt and id (the tiebreak for
 * leads changed in the same millisecond). Opaque to the script.
 */
export type PullCursor = { at: Date; id: string };

export function encodeCursor(c: PullCursor): string {
  return Buffer.from(`${c.at.toISOString()}|${c.id}`, "utf8").toString("base64url");
}

/** Null for a missing or unreadable cursor (the pull then starts from the beginning). */
export function decodeCursor(s: string | null | undefined): PullCursor | null {
  if (!s || s.length > 200 || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const raw = Buffer.from(s, "base64url").toString("utf8");
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([A-Za-z0-9_-]{1,40})$/.exec(raw);
  if (!m) return null;
  const at = new Date(m[1]);
  return Number.isNaN(at.getTime()) ? null : { at, id: m[2] };
}

/**
 * Changes younger than this wait for the next pull, so a desk write that
 * commits a moment after its timestamp can't slip behind the cursor.
 */
export const PULL_SETTLE_MS = 5_000;
/** Notes are re-sent from a little before the cursor; the script skips ones already in the cell. */
const NOTE_OVERLAP_MS = 2 * 60_000;

const PULL_LEAD_SELECT = {
  id: true,
  phone: true,
  firstName: true,
  lastName: true,
  email: true,
  stage: true,
  attempts: true,
  lostReason: true,
  callbackReason: true,
  bookedVia: true,
  dials: true,
  lastCalledAt: true,
  apptAt: true,
  callbackAt: true,
  sheetStatus: true,
  updatedAt: true,
} satisfies Prisma.LeadSelect;

export function pullLimit(v: string | null | undefined): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, PULL_MAX_LIMIT) : PULL_DEFAULT_LIMIT;
}

/**
 * One page of leads changed since `since`, oldest change first. `next` is
 * the cursor to send next time (null when nothing has been pulled yet) and
 * `more` says whether another page is waiting.
 */
export async function pullLeads(input: {
  sync: { id: string; clinicId: string; style: SheetStyle };
  since: string | null;
  limit: number;
  now?: Date;
  rules?: CallRulesConfig;
}): Promise<{ leads: PulledLead[]; next: string | null; more: boolean }> {
  const { sync } = input;
  const clinicId = sync.clinicId;
  const now = input.now ?? new Date();
  const tz = (input.rules ?? (await loadRules(clinicId))).timezone;
  const cursor = decodeCursor(input.since);

  const rows = await prisma.lead.findMany({
    where: {
      clinicId,
      updatedAt: { lte: new Date(now.getTime() - PULL_SETTLE_MS) },
      ...(cursor ? { OR: [{ updatedAt: { gt: cursor.at } }, { updatedAt: cursor.at, id: { gt: cursor.id } }] } : {}),
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: input.limit + 1,
    select: PULL_LEAD_SELECT,
  });
  const more = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const next = last ? encodeCursor({ at: last.updatedAt, id: last.id }) : cursor ? encodeCursor(cursor) : null;

  if (page.length) {
    // Desk work only: imports and the sheet's own changes aren't news to the sheet.
    const acts = await prisma.leadActivity.findMany({
      where: { leadId: { in: page.map((l) => l.id) }, kind: { notIn: ["import", "sheet"] } },
      select: { leadId: true, userId: true, outcome: true, at: true, day: true, note: true },
      orderBy: { at: "asc" },
    });
    const names = await userNames(acts.map((a) => a.userId));
    const byLead = new Map<string, typeof acts>();
    for (const a of acts) {
      const list = byLead.get(a.leadId) ?? [];
      list.push(a);
      byLead.set(a.leadId, list);
    }
    const notesFrom = cursor ? cursor.at.getTime() - NOTE_OVERLAP_MS : -Infinity;
    const leads: PulledLead[] = page.map((l) => {
      const mine = byLead.get(l.id) ?? [];
      const worker = [...mine].reverse().find((a) => a.userId);
      const newNotes: PulledLead["newNotes"] = [];
      for (const a of mine) {
        if (!a.note || a.at.getTime() <= notesFrom) continue;
        const text = decryptField(a.note);
        if (!text || isDecryptFailure(text)) continue;
        newNotes.push({ day: mmdd(a.day), by: initials(a.userId ? names.get(a.userId) : null), text });
      }
      return {
        leadId: l.id,
        phone: l.phone,
        firstName: l.firstName,
        lastName: l.lastName,
        email: l.email,
        status: pullStatus(l, sync.style),
        stage: l.stage,
        caller: worker ? initials(names.get(worker.userId!)) || null : null,
        lastCalled: l.lastCalledAt ? dayInTz(l.lastCalledAt, tz) : null,
        calls: l.dials,
        answered: mine.some((a) => TALK.has(a.outcome)) ? 1 : 0,
        booked: EVER_BOOKED_STAGES.has(l.stage) || !!l.bookedVia || mine.some((a) => a.outcome === "book") ? 1 : 0,
        appointment: sheetDateTime(l.apptAt, tz),
        callback: l.stage === "nurture" ? sheetDateTime(l.callbackAt, tz) : null,
        newNotes: newNotes.slice(-MAX_PULL_NOTES),
      };
    });
    await markPulled(clinicId, leads, now);
    await finishPull(sync.id, clinicId, now);
    return { leads, next, more };
  }
  await finishPull(sync.id, clinicId, now);
  return { leads: [], next, more };
}

/**
 * Write down what the sheet now shows. One statement for the page, and it
 * never sets "updatedAt" (Prisma's @updatedAt is only set by Prisma's own
 * update calls), so the leads don't come back in the next pull. Leaving the
 * column alone, rather than writing back the value read, also means a desk
 * change that lands in between is never hidden from the next pull.
 */
async function markPulled(clinicId: string, leads: PulledLead[], now: Date): Promise<void> {
  const values = Prisma.join(leads.map((l) => Prisma.sql`(${l.leadId}, ${l.status})`));
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "Lead" AS l
    SET "sheetStatus" = v.status, "sheetSyncedAt" = CAST(${now.toISOString()} AS timestamp(3))
    FROM (VALUES ${values}) AS v(id, status)
    WHERE l.id = v.id AND l."clinicId" = ${clinicId}`);
}

async function finishPull(syncId: string, clinicId: string, now: Date): Promise<void> {
  await prisma.clinicSheetSync.update({
    where: { id: syncId },
    data: { lastPullAt: now, lastError: null, rowsLinked: await linkedCount(clinicId) },
  });
}
