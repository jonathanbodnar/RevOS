/**
 * Google Sheet sync on the server (sheet-sync-server.ts and its routes), run
 * against an isolated Prisma: lead and activity calls go to a small in-memory
 * table, anything else unexpected throws. Made-up people and 555-01xx numbers.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { createRequire } from "node:module";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { decryptField, encryptField } from "../encryption";
import { DEFAULT_RULES } from "./rules";
import { initials, isWellFormedSheetKey, PushBodySchema } from "./sheet-sync";
import {
  BAD_KEY_MESSAGE,
  createSheetSyncKey,
  decodeCursor,
  encodeCursor,
  hashSheetKey,
  newSheetKey,
  pullLeads,
  pushRows,
  requireSheetSyncApi,
  resetSheetSyncLimits,
  SHEET_KEY_LIMIT,
} from "./sheet-sync-server";
import { GET as configGET } from "../../app/api/sheet-sync/v1/config/route";
import { POST as pushPOST } from "../../app/api/sheet-sync/v1/push/route";
import { POST as eventPOST } from "../../app/api/sheet-sync/v1/event/route";
import { GET as pullGET } from "../../app/api/sheet-sync/v1/pull/route";
import {
  DELETE as syncDELETE,
  GET as syncGET,
  PATCH as syncPATCH,
  POST as syncPOST,
} from "../../app/api/call-center/[clinicId]/sheet-sync/route";
import { POST as eventsPOST } from "../../app/api/call-center/events/route";

process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
const nextAuth = createRequire(import.meta.url)("next-auth/next");

// Friday Nov 13, 2026, noon in Chicago.
const NOW = new Date("2026-11-13T18:00:00Z");
const RULES = { ...DEFAULT_RULES, timezone: "America/Chicago" };
const SYNC = { id: "sync-1", clinicId: "clinic-1", style: "detailed" as const };

// ── An in-memory lead table behind the Prisma calls the sync makes ─────────

type Row = Record<string, unknown>;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]) => {
    if (k === "OR") return (cond as Row[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as Row;
      const t = (x: unknown) => (x instanceof Date ? x.getTime() : x) as number;
      if ("in" in c && !(c.in as unknown[]).includes(v)) return false;
      if ("notIn" in c && (c.notIn as unknown[]).includes(v)) return false;
      if ("not" in c && (c.not === null ? v == null : v === c.not)) return false;
      if ("gt" in c && !(t(v) > t(c.gt))) return false;
      if ("lte" in c && !(t(v) <= t(c.lte))) return false;
      return true;
    }
    return (v instanceof Date ? v.getTime() : v) === (cond instanceof Date ? cond.getTime() : cond);
  });
}

function lead(over: Row): Row {
  return {
    clinicId: "clinic-1",
    firstName: null,
    lastName: null,
    email: null,
    externalId: null,
    stage: "new",
    attempts: 0,
    dials: 0,
    lostReason: null,
    callbackReason: null,
    bookedVia: null,
    lastCalledAt: null,
    apptAt: null,
    callbackAt: null,
    nextDueDay: null,
    lastNote: null,
    priority: false,
    customerId: null,
    consentAt: null,
    leadSource: null,
    sheetStatus: null,
    sheetSyncedAt: null,
    updatedAt: new Date("2026-11-13T17:00:00Z"),
    ...over,
  };
}

let restore: () => void;
let db: {
  leads: Row[];
  acts: Row[];
  users: Row[];
  updates: { id: string; data: Row }[];
  raw: { strings: string; values: unknown[] }[];
  audits: Row[];
  syncUpdates: Row[];
  imports: Row[];
};

function install() {
  mock.method(prisma.lead, "findMany", async (args: { where?: Row; select?: Row; orderBy?: Row[]; take?: number }) => {
    let out = db.leads.filter((l) => matches(l, args.where));
    if (args.orderBy) {
      out = [...out].sort((a, b) => {
        for (const o of args.orderBy!) {
          const [k] = Object.keys(o);
          const x = a[k] instanceof Date ? (a[k] as Date).getTime() : (a[k] as string);
          const y = b[k] instanceof Date ? (b[k] as Date).getTime() : (b[k] as string);
          if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      });
    }
    if (args.take) out = out.slice(0, args.take);
    // importRows asks for desk activity (anything that isn't an import).
    if (args.select?.activities) {
      return out.map((l) => ({ ...l, activities: db.acts.filter((a) => a.leadId === l.id && a.kind !== "import").slice(0, 1) }));
    }
    return out.map((l) => ({ ...l }));
  });
  mock.method(prisma.lead, "update", async (args: { where: { id: string }; data: Row }) => {
    const l = db.leads.find((x) => x.id === args.where.id)!;
    db.updates.push({ id: args.where.id, data: args.data });
    Object.assign(l, args.data, { updatedAt: new Date() });
    return l;
  });
  mock.method(prisma.lead, "count", async (args: { where?: Row }) => db.leads.filter((l) => matches(l, args.where)).length);
  Reflect.set(prisma.lead, "createManyAndReturn", async (args: { data: Row[] }) => {
    const made = args.data.map((d) => lead({ ...d, id: `lead-${d.phone}`, updatedAt: new Date() }));
    db.leads.push(...made);
    return made.map((m) => ({ id: m.id, phone: m.phone }));
  });
  mock.method(prisma.leadActivity, "findMany", async (args: { where?: Row }) => db.acts.filter((a) => matches(a, args.where)));
  mock.method(prisma.leadActivity, "createMany", async (args: { data: Row[] }) => {
    db.acts.push(...args.data);
    return { count: args.data.length };
  });
  mock.method(prisma.user, "findMany", async (args: { where?: Row }) => db.users.filter((u) => matches(u, args.where)));
  mock.method(prisma.leadImport, "create", async (args: { data: Row }) => {
    db.imports.push(args.data);
    return { id: "imp-1", createdAt: NOW };
  });
  mock.method(prisma.leadImport, "update", async () => ({}));
  mock.method(prisma.clinicSheetSync, "update", async (args: { data: Row }) => {
    db.syncUpdates.push(args.data);
    return {};
  });
  mock.method(prisma, "$queryRaw", async () => []);
  mock.method(prisma, "$executeRaw", async (sql: { strings: string[]; values: unknown[] }) => {
    db.raw.push({ strings: sql.strings.join("?"), values: sql.values });
    return 0;
  });
  mock.method(prisma.auditLog, "create", async (args: { data: Row }) => {
    db.audits.push(args.data);
    return {};
  });
}

beforeEach(() => {
  restore = isolatePrisma();
  resetSheetSyncLimits();
  db = { leads: [], acts: [], users: [], updates: [], raw: [], audits: [], syncUpdates: [], imports: [] };
  install();
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

const push = (rows: Row[], extra: Row = {}) =>
  pushRows({ sync: SYNC, body: PushBodySchema.parse({ rows, ...extra }), now: NOW, rules: RULES });
const pull = (since: string | null = null, limit = 500, style: "detailed" | "simple" = "detailed") =>
  pullLeads({ sync: { ...SYNC, style }, since, limit, now: NOW, rules: RULES });
const find = (id: string) => db.leads.find((l) => l.id === id)!;
const sheetActs = () => db.acts.filter((a) => a.kind === "sheet");

// ── Keys and the guard ──────────────────────────────────────────────────────

test("keys: rvs_ + 43 base64url characters; only the sha256 is stored", async () => {
  const k = newSheetKey();
  assert.ok(isWellFormedSheetKey(k));
  assert.equal(k.length, 47);
  assert.equal(hashSheetKey(k), crypto.createHash("sha256").update(k).digest("hex"));
  mock.method(prisma.clinicSheetSync, "findUnique", async () => ({ revokedAt: null }));
  const upsert = mock.method(prisma.clinicSheetSync, "upsert", async (args: { create: Row }) => ({
    id: "sync-1", tokenHint: args.create.tokenHint, style: "simple", sheetName: null, sheetUrl: null, createdAt: NOW,
    revokedAt: null, lastPushAt: null, lastPullAt: null, lastError: null, rowsLinked: 0,
  }));
  const made = await createSheetSyncKey({ clinicId: "clinic-1", createdById: "u1", style: "simple", now: NOW });
  const args = upsert.mock.calls[0].arguments[0] as unknown as { create: Row; update: Row };
  assert.equal(args.create.tokenHash, hashSheetKey(made.key));
  assert.equal(args.create.tokenHint, made.key.slice(-4));
  assert.equal(args.update.revokedAt, null, "a new key turns the row back on");
  assert.ok(!JSON.stringify(args).includes(made.key), "the key itself is never stored");
  assert.equal(made.replaced, true);
});

function req(path: string, init: { method?: string; key?: string | null; body?: unknown; ip?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-real-ip": init.ip ?? "203.0.113.9" };
  if (init.key !== null) headers.authorization = `Bearer ${init.key ?? KEY}`;
  return new Request(`http://localhost/api/sheet-sync/v1/${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}
const KEY = "rvs_" + "b".repeat(43);
const liveSync = (over: Row = {}) =>
  mock.method(prisma.clinicSheetSync, "findUnique", async (args: { where: { tokenHash?: string } }) =>
    args.where.tokenHash === hashSheetKey(KEY)
      ? { id: "sync-1", clinicId: "clinic-1", style: "detailed", revokedAt: null, clinic: { id: "clinic-1", name: "St. Mary's", isActive: true }, ...over }
      : null,
  );

test("auth: a missing, malformed, unknown or turned-off key is a 401 with one message", async () => {
  const lookups = liveSync({ revokedAt: new Date("2026-11-01") });
  for (const r of [req("config", { key: null }), req("config", { key: "rvs_short" }), req("config", { key: "Basic abc" })]) {
    const res = await configGET(r);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: BAD_KEY_MESSAGE });
  }
  assert.equal(lookups.mock.callCount(), 0, "malformed keys never reach the database");
  for (const key of ["rvs_" + "z".repeat(43), KEY]) {
    const res = await configGET(req("config", { key }));
    assert.equal(res.status, 401, key);
  }
  // A turned-off key that keeps calling is logged once, without the key.
  await configGET(req("config"));
  const denied = db.audits.filter((a) => a.action === "sheet_sync.denied");
  assert.equal(denied.length, 1);
  assert.equal(denied[0].clinicId, "clinic-1");
  assert.ok(!JSON.stringify(db.audits).includes(KEY));

  mock.restoreAll();
  install();
  liveSync({ clinic: { id: "clinic-1", name: "St. Mary's", isActive: false } });
  assert.equal((await configGET(req("config"))).status, 401, "inactive clinic");
});

test("config: style, the status dropdown and the clinic's time zone", async () => {
  liveSync({ style: "simple" });
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => ({ state: "FL" }));
  const res = await configGET(req("config"));
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.clinicName, "St. Mary's");
  assert.equal(json.style, "simple");
  assert.equal(json.timezone, "America/New_York");
  assert.ok(json.statuses.includes("Not Called Yet") && json.statuses.includes("Booked then cancelled"));
  assert.deepEqual(db.audits.map((a) => a.action), ["sheet_sync.config"]);
});

test("rate limit: 120 requests per key per 10 minutes, then 429", async () => {
  liveSync();
  for (let i = 0; i < SHEET_KEY_LIMIT.max; i++) {
    const r = await requireSheetSyncApi(req("config"));
    assert.ok(!("error" in r), `request ${i + 1}`);
  }
  const over = await requireSheetSyncApi(req("config"));
  assert.ok("error" in over);
  assert.equal(over.error.status, 429);
  assert.equal(db.audits.filter((a) => a.action === "sheet_sync.denied").length, 1);
});

// ── Push ────────────────────────────────────────────────────────────────────

test("push: a new row starts a lead like a file import and gets its RevOS ID", async () => {
  const r = await push(
    [
      { row: 2, phones: [5550100101], firstName: "ANA", lastName: "TEST", status: "Attempt 2", notes: "asked about pricing", lastCalled: "11/12/2026" },
      { row: 3, phones: ["(555) 010-0102"], status: "Call Back", callback: "2026-11-16 15:00" },
      { row: 4, phones: ["555-010-0103"], status: "Do Not Call" },
    ],
    { sheetName: "St. Mary's Client Marketing Sheet", sheetUrl: "https://docs.google.com/spreadsheets/d/abc/edit" },
  );
  assert.deepEqual(r.rows, [
    { row: 2, leadId: "lead-5550100101", created: true },
    { row: 3, leadId: "lead-5550100102", created: true },
    { row: 4, leadId: "lead-5550100103", created: true },
  ]);
  assert.equal(r.counts.created, 3);
  assert.equal(r.importId, "imp-1");
  assert.deepEqual(db.imports[0], { clinicId: "clinic-1", source: "sheet", fileName: "St. Mary's Client Marketing Sheet", via: "sheet", status: "running" });

  const ana = find("lead-5550100101");
  assert.deepEqual([ana.firstName, ana.lastName, ana.stage, ana.attempts, ana.source], ["Ana", "Test", "cycle", 2, "sheet"]);
  // Called Thursday: the next try is one work day on (Friday, today).
  assert.equal(ana.nextDueDay, "2026-11-13");
  assert.equal(decryptField(ana.lastNote as string), "asked about pricing");
  assert.equal(ana.sheetStatus, "Attempt 2");
  assert.ok(ana.sheetSyncedAt instanceof Date);
  const ben = find("lead-5550100102");
  assert.equal(ben.stage, "nurture");
  assert.equal((ben.callbackAt as Date).toISOString(), "2026-11-16T21:00:00.000Z");
  assert.equal(ben.nextDueDay, "2026-11-16");
  assert.equal(find("lead-5550100103").stage, "dnc");
  // The sheet's name and link are kept; the linked count is a real count.
  const last = db.syncUpdates.at(-1)!;
  assert.equal(last.sheetName, "St. Mary's Client Marketing Sheet");
  assert.equal(last.sheetUrl, "https://docs.google.com/spreadsheets/d/abc/edit");
  assert.equal(last.rowsLinked, 3);
  assert.equal(last.lastError, null);
});

test("push: only a Google Sheets link is kept", () => {
  assert.equal(PushBodySchema.parse({ rows: [], sheetUrl: "javascript:alert(1)" }).sheetUrl, null);
  assert.equal(PushBodySchema.parse({ rows: [], sheetUrl: "https://evil.example/spreadsheets/d/x" }).sheetUrl, null);
});

test("push: first link of an existing lead: the desk's status wins, blanks are filled", async () => {
  db.leads.push(lead({ id: "L1", phone: "5550100101", stage: "booked", bookedVia: "phone", firstName: "Ana", apptAt: null }));
  const r = await push([
    { row: 2, phones: ["5550100101"], firstName: "Someone", lastName: "Test", email: "ANA@EXAMPLE.TEST", externalId: "C-1", status: "Attempt 3", statusEdited: true, appointment: "2026-11-20 10:00" },
  ]);
  assert.deepEqual(r.rows, [{ row: 2, leadId: "L1", created: false }]);
  const l = find("L1");
  assert.equal(l.stage, "booked");
  assert.deepEqual([l.firstName, l.lastName, l.email, l.externalId], ["Ana", "Test", "ana@example.test", "C-1"]);
  // A blank appointment is filled even on the first link.
  assert.equal((l.apptAt as Date).toISOString(), "2026-11-20T16:00:00.000Z");
  assert.equal(l.sheetStatus, "Attempt 3", "what the sheet shows, so the next pull rewrites it");
  assert.equal(r.counts.linked, 1);
  assert.equal(r.counts.statusChanges, 0);
  assert.equal(db.imports.length, 0, "no import for rows that all matched");
});

test("push: a person's status edit on a linked lead is applied and logged", async () => {
  db.leads.push(lead({ id: "L1", phone: "5550100101", stage: "cycle", attempts: 1, sheetStatus: "Attempt 1", sheetSyncedAt: NOW, lastCalledAt: new Date("2026-11-12T18:00:00Z") }));
  const r = await push([{ row: 2, leadId: "L1", phones: ["5550100101"], status: "Not Interested", statusEdited: true }]);
  assert.equal(r.counts.statusChanges, 1);
  const l = find("L1");
  assert.deepEqual([l.stage, l.lostReason, l.nextDueDay, l.attempts], ["lost", "Not interested", null, 0]);
  const [a] = sheetActs();
  assert.deepEqual([a.kind, a.outcome, a.userId, a.day], ["sheet", "status", null, "2026-11-13"]);
  assert.equal(decryptField(a.note as string), "Sheet: Not Interested");
  assert.notEqual(a.note, "Sheet: Not Interested", "encrypted at rest");

  // "Attempt 3" on a no-answer lead: the tries follow the sheet.
  db.leads.push(lead({ id: "L2", phone: "5550100102", stage: "cycle", attempts: 1, sheetStatus: "Attempt 1", sheetSyncedAt: NOW }));
  await push([{ row: 3, leadId: "L2", phones: ["5550100102"], status: "Attempt 3", statusEdited: true }]);
  assert.equal(find("L2").attempts, 3);
});

test("push: no change when the edit flag is off, the text is what RevOS wrote, or it means the same", async () => {
  db.leads.push(
    lead({ id: "L1", phone: "5550100101", stage: "booked", sheetStatus: "Attempt 1", sheetSyncedAt: NOW }),
    lead({ id: "L2", phone: "5550100102", stage: "cycle", attempts: 2, sheetStatus: "Attempt 2", sheetSyncedAt: NOW }),
    lead({ id: "L3", phone: "5550100103", stage: "cycle", attempts: 1, sheetStatus: "Attempt 1", sheetSyncedAt: NOW }),
    lead({ id: "L4", phone: "5550100104", stage: "nurture", sheetStatus: "Call Back", sheetSyncedAt: NOW }),
  );
  const r = await push([
    // The sheet is behind the desk and only the notes were edited.
    { row: 2, leadId: "L1", phones: ["5550100101"], status: "Attempt 1", statusEdited: false, notesEdited: true, notes: "hi" },
    // Unchanged text.
    { row: 3, leadId: "L2", phones: ["5550100102"], status: "Attempt 2", statusEdited: true },
    // Same meaning in other words: keep the desk's detail.
    { row: 4, leadId: "L3", phones: ["5550100103"], status: "No Answer", statusEdited: true },
    // A cleared cell never changes the desk.
    { row: 5, leadId: "L4", phones: ["5550100104"], status: "", statusEdited: true },
  ]);
  assert.equal(r.counts.statusChanges, 0);
  assert.deepEqual(["L1", "L2", "L3", "L4"].map((id) => find(id).stage), ["booked", "cycle", "cycle", "nurture"]);
  assert.equal(find("L3").sheetStatus, "No Answer", "the sheet's own words are remembered");
  assert.equal(find("L4").sheetStatus, "");
});

test("push: Do not call always sticks, even on first link; nothing takes a lead out of it", async () => {
  db.leads.push(
    lead({ id: "L1", phone: "5550100101", stage: "booked", attempts: 0, dials: 4 }),
    lead({ id: "L2", phone: "5550100102", stage: "dnc", sheetStatus: "Do Not Call", sheetSyncedAt: NOW }),
  );
  const r = await push([
    { row: 2, phones: ["5550100101"], status: "Do Not Call", statusEdited: false },
    { row: 3, leadId: "L2", phones: ["5550100102"], status: "Attempt 1", statusEdited: true },
  ]);
  assert.equal(find("L1").stage, "dnc");
  assert.equal(find("L1").dials, 4, "the desk's counters are kept");
  assert.equal(find("L2").stage, "dnc");
  assert.equal(r.counts.dnc, 1);
});

test("push: an edited Notes cell adds only its new lines as history, never the desk's note", async () => {
  db.users.push({ id: "u1", name: "Jamaine Williams" });
  db.leads.push(lead({ id: "L1", phone: "5550100101", sheetSyncedAt: NOW, sheetStatus: "", lastNote: encryptField("11/12: desk note") }));
  db.acts.push(
    { leadId: "L1", kind: "sheet", outcome: "note", userId: null, day: "2026-11-10", note: encryptField("old sheet line") },
    { leadId: "L1", kind: "fresh", outcome: "na", userId: "u1", day: "2026-11-12", note: encryptField("left a voicemail") },
  );
  const r = await push([
    { row: 2, leadId: "L1", phones: ["5550100101"], notesEdited: true, notes: "old sheet line\n11/12 JW: left a voicemail\n  wants  evenings  " },
  ]);
  assert.equal(r.counts.notes, 1);
  const notes = sheetActs().filter((a) => a.outcome === "note" && a.day === "2026-11-13");
  assert.equal(notes.length, 1);
  assert.equal(decryptField(notes[0].note as string), "wants evenings");
  assert.equal(decryptField(find("L1").lastNote as string), "11/12: desk note", "lastNote is left alone");

  // Sending the same cell again adds nothing.
  await push([{ row: 2, leadId: "L1", phones: ["5550100101"], notesEdited: true, notes: "old sheet line\nwants evenings" }]);
  assert.equal(sheetActs().filter((a) => a.outcome === "note").length, 2);
});

test("push: appointment and call-back cells count only for booked / call-back leads", async () => {
  db.leads.push(
    lead({ id: "L1", phone: "5550100101", stage: "booked", apptAt: new Date("2026-11-20T16:00:00Z"), confirm48Day: "2026-11-18", sheetStatus: "Appointment Set via Phone", sheetSyncedAt: NOW }),
    lead({ id: "L2", phone: "5550100102", stage: "cycle", attempts: 1, sheetStatus: "Attempt 1", sheetSyncedAt: NOW }),
  );
  await push([
    { row: 2, leadId: "L1", phones: ["5550100101"], status: "Appointment Set via Phone", appointment: "11/21/2026 9:30 AM", appointmentEdited: true },
    { row: 3, leadId: "L2", phones: ["5550100102"], status: "Attempt 1", appointment: "2026-11-21 10:00", appointmentEdited: true },
  ]);
  const l1 = find("L1");
  assert.equal((l1.apptAt as Date).toISOString(), "2026-11-21T15:30:00.000Z");
  assert.equal(l1.confirm48Day, null, "confirmation calls start over");
  assert.equal(find("L2").apptAt, null);
  assert.deepEqual(sheetActs().map((a) => a.outcome), ["appt"]);
});

test("push: a RevOS ID from another clinic or a copied row doesn't link the wrong lead", async () => {
  db.leads.push(
    lead({ id: "OTHER", clinicId: "clinic-2", phone: "5550100109" }),
    lead({ id: "L1", phone: "5550100101", sheetSyncedAt: NOW }),
  );
  const r = await push([
    { row: 2, leadId: "OTHER", phones: ["5550100109"] },
    // Copied from L1's row (hidden ID came along) but it's someone else's phone.
    { row: 3, leadId: "L1", phones: ["5550100102"], firstName: "New" },
    // A stale ID with no phone left.
    { row: 4, leadId: "GONE", phones: [] },
    { row: 5, phones: ["12"] },
    { row: "x" },
  ]);
  assert.deepEqual(r.rows, [
    { row: 0, leadId: null, created: false, error: "invalid" },
    { row: 2, leadId: "lead-5550100109", created: true },
    { row: 3, leadId: "lead-5550100102", created: true },
    { row: 4, leadId: null, created: false, error: "no_phone" },
    { row: 5, leadId: null, created: false, error: "no_phone" },
  ]);
  assert.equal(find("OTHER").sheetSyncedAt, null);
  assert.equal(find("L1").firstName, null);
  assert.equal(r.counts.invalid, 1);
  assert.equal(r.counts.noPhone, 2);
});

// ── Pull ────────────────────────────────────────────────────────────────────

test("pull: pages in change order with a cursor; recent changes wait a few seconds", async () => {
  const t = (s: string) => new Date(`2026-11-13T17:${s}Z`);
  db.leads.push(
    lead({ id: "b", phone: "5550100102", updatedAt: t("00:00.000") }),
    lead({ id: "a", phone: "5550100101", updatedAt: t("00:00.000") }),
    lead({ id: "c", phone: "5550100103", updatedAt: t("30:00.000") }),
    lead({ id: "d", phone: "5550100104", updatedAt: new Date(NOW.getTime() - 1000) }),
  );
  const p1 = await pull(null, 2);
  assert.deepEqual(p1.leads.map((l) => l.leadId), ["a", "b"]);
  assert.equal(p1.more, true);
  assert.deepEqual(decodeCursor(p1.next), { at: t("00:00.000"), id: "b" });
  const p2 = await pull(p1.next, 2);
  assert.deepEqual(p2.leads.map((l) => l.leadId), ["c"]);
  assert.equal(p2.more, false);
  const p3 = await pull(p2.next, 2);
  assert.deepEqual(p3.leads, []);
  assert.equal(p3.next, p2.next, "an empty page keeps the cursor");
  assert.equal((await pull(null, 10)).leads.length, 3, "d changed under 5 seconds ago");
  assert.equal(decodeCursor("not a cursor"), null);
  assert.equal(decodeCursor(encodeCursor({ at: NOW, id: "x" }))!.id, "x");
});

test("pull: the sheet's own words stay when they mean the lead's status", async () => {
  db.leads.push(
    lead({ id: "a", phone: "5550100101", stage: "cycle", attempts: 1, sheetStatus: "Voicemail" }),
    lead({ id: "b", phone: "5550100102", stage: "booked", sheetStatus: "Attempt 1" }),
    lead({ id: "c", phone: "5550100103", stage: "new", sheetStatus: null }),
    lead({ id: "d", phone: "5550100104", stage: "cycle", attempts: 2, sheetStatus: "Attempt 1" }),
    lead({ id: "e", phone: "5550100105", stage: "lost", lostReason: "Unable to contact", sheetStatus: "Lost" }),
  );
  const detailed = Object.fromEntries((await pull()).leads.map((l) => [l.leadId, l.status]));
  assert.deepEqual(detailed, { a: "Voicemail", b: "Appointment Set via Phone", c: "", d: "Attempt 2", e: "Lost" });
  // A simple sheet with nothing written yet gets the simple words.
  for (const l of db.leads) l.sheetStatus = null;
  const simple = Object.fromEntries((await pull(null, 500, "simple")).leads.map((l) => [l.leadId, l.status]));
  assert.deepEqual(simple, { a: "No Answer", b: "Booked", c: "Not Called Yet", d: "No Answer", e: "Lost" });
});

test("pull: caller, counts, dates and the desk's notes since the cursor", async () => {
  db.users.push({ id: "u1", name: "Jamaine Williams" }, { id: "u2", name: "ana maría lópez" });
  const cursorAt = new Date("2026-11-13T16:00:00Z");
  db.leads.push(
    lead({
      id: "L1", phone: "5550100101", stage: "booked", dials: 3, bookedVia: "phone",
      lastCalledAt: new Date("2026-11-13T03:00:00Z"), apptAt: new Date("2026-11-20T16:00:00Z"),
      callbackAt: new Date("2026-11-14T15:00:00Z"), updatedAt: new Date("2026-11-13T17:00:00Z"),
    }),
    lead({ id: "L2", phone: "5550100102", stage: "nurture", callbackAt: new Date("2026-11-16T21:00:00Z"), updatedAt: new Date("2026-11-13T17:00:00Z") }),
  );
  db.acts.push(
    { leadId: "L1", kind: "fresh", outcome: "na", userId: "u2", at: new Date("2026-11-10T15:00:00Z"), day: "2026-11-10", note: encryptField("old note") },
    { leadId: "L1", kind: "cycle", outcome: "book", userId: "u1", at: new Date("2026-11-13T16:30:00Z"), day: "2026-11-13", note: encryptField("booked for a consult") },
    { leadId: "L1", kind: "sheet", outcome: "note", userId: null, at: new Date("2026-11-13T16:40:00Z"), day: "2026-11-13", note: encryptField("from the sheet") },
    { leadId: "L1", kind: "inbound", outcome: "missed", userId: null, at: new Date("2026-11-13T16:50:00Z"), day: "2026-11-13", note: null },
  );
  const page = await pull(encodeCursor({ at: cursorAt, id: "0" }));
  const l1 = page.leads.find((l) => l.leadId === "L1")!;
  assert.deepEqual(
    { caller: l1.caller, lastCalled: l1.lastCalled, calls: l1.calls, answered: l1.answered, booked: l1.booked, appointment: l1.appointment, callback: l1.callback },
    { caller: "JW", lastCalled: "2026-11-12", calls: 3, answered: 1, booked: 1, appointment: "2026-11-20 10:00", callback: null },
  );
  assert.deepEqual(l1.newNotes, [{ day: "11/13", by: "JW", text: "booked for a consult" }]);
  const l2 = page.leads.find((l) => l.leadId === "L2")!;
  assert.deepEqual([l2.caller, l2.answered, l2.booked, l2.callback], [null, 0, 0, "2026-11-16 15:00"]);
  // From the start, every desk note comes along.
  const all = await pull(null);
  assert.deepEqual(all.leads.find((l) => l.leadId === "L1")!.newNotes.map((n) => [n.by, n.text]), [["AL", "old note"], ["JW", "booked for a consult"]]);
  assert.equal(initials("Cher"), "C");
  assert.equal(initials("  "), "");
});

test("pull: writing down the sheet's status never touches updatedAt", async () => {
  const updatedAt = new Date("2026-11-13T17:00:00Z");
  db.leads.push(lead({ id: "L1", phone: "5550100101", stage: "cycle", attempts: 1, updatedAt }));
  db.leads.push(lead({ id: "L2", phone: "5550100102", stage: "lost", lostReason: "Not interested", updatedAt }));
  await pull();
  assert.equal(db.updates.length, 0, "no Prisma update (it would set @updatedAt)");
  assert.equal(db.raw.length, 1, "one statement for the page");
  const [sql] = db.raw;
  assert.ok(!sql.strings.includes("updatedAt"));
  assert.match(sql.strings, /UPDATE "Lead" AS l\s+SET "sheetStatus" = v\.status, "sheetSyncedAt" = CAST\(\? AS timestamp\(3\)\)/);
  assert.match(sql.strings, /WHERE l\.id = v\.id AND l\."clinicId" = \?/);
  assert.deepEqual(sql.values, [NOW.toISOString(), "L1", "Attempt 1", "L2", "Not Interested", "clinic-1"]);
  assert.equal(find("L1").updatedAt, updatedAt);
});

// ── Routes and audit ────────────────────────────────────────────────────────

test("push and pull routes: counts in the audit log, never names, phones or notes", async () => {
  liveSync();
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => ({ state: "TX" }));
  db.users.push({ id: "u1", name: "Jamaine Williams" });
  const res = await pushPOST(
    req("push", {
      method: "POST",
      body: { sheetName: "Sheet", via: "auto", rows: [{ row: 2, phones: ["555-010-0177"], firstName: "Zelda", lastName: "Quill", email: "zq@example.test", notes: "secret clinical note", status: "Attempt 1" }] },
    }),
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json.rows, [{ row: 2, leadId: "lead-5550100177", created: true }]);
  const lead177 = find("lead-5550100177");
  lead177.updatedAt = new Date(Date.now() - 60_000);
  db.acts.push({ leadId: lead177.id, kind: "fresh", outcome: "na", userId: "u1", at: new Date(), day: "2026-12-03", note: encryptField("desk secret") });
  const pulled = await pullGET(req("pull?limit=50"));
  assert.equal(pulled.status, 200);
  const body = await pulled.json();
  assert.equal(body.leads[0].firstName, "Zelda");

  const actions = db.audits.map((a) => a.action);
  assert.deepEqual(actions, ["sheet_sync.push", "sheet_sync.pull"]);
  const logged = JSON.stringify(db.audits);
  for (const secret of ["Zelda", "Quill", "zq@example", "5550100177", "555-010-0177", "secret clinical", "desk secret", KEY]) {
    assert.ok(!logged.includes(secret), `audit leaks ${secret}`);
  }
  const pushMeta = JSON.parse(db.audits[0].metadata as string);
  assert.equal(pushMeta.created, 1);
  assert.equal(pushMeta.via, "auto");
  assert.equal(JSON.parse(db.audits[1].metadata as string).leads, 1);
});

test("script events: menu items and failures, short codes only", async () => {
  liveSync();
  const send = (body: unknown) => eventPOST(req("event", { method: "POST", body }));
  assert.equal((await send({ action: "turn_on" })).status, 200);
  assert.equal((await send({ action: "error", detail: "http_500" })).status, 200);
  assert.equal((await send({ action: "error", detail: "Ana Test 555-0101" })).status, 400);
  assert.equal((await send({ action: "delete_everything" })).status, 400);
  assert.deepEqual(db.audits.map((a) => a.action), ["ui.sheet_sync.script_turn_on", "ui.sheet_sync.script_error"]);
  assert.equal(JSON.parse(db.audits[1].metadata as string).detail, "http_500");
  assert.equal((await eventPOST(req("event", { method: "POST", body: { action: "turn_on" }, key: null }))).status, 401);
});

test("push route: a body it can't read is a 400 that lands on the card", async () => {
  liveSync();
  const bad = await pushPOST(req("push", { method: "POST", body: { rows: "everything" } }));
  assert.equal(bad.status, 400);
  assert.match(db.syncUpdates.at(-1)!.lastError as string, /couldn't read/);
  assert.deepEqual(db.audits.map((a) => a.action), ["sheet_sync.push_rejected"]);
  const tooMany = await pushPOST(req("push", { method: "POST", body: { rows: Array.from({ length: 501 }, (_, i) => ({ row: i + 2 })) } }));
  assert.equal(tooMany.status, 400);
});

// ── Staff routes ────────────────────────────────────────────────────────────

function session(role: string | null, id = "user-1") {
  mock.method(nextAuth, "getServerSession", async () =>
    role ? { user: { id, email: "x@example.test", originalRole: role, role, effectiveClinicId: null, clinicId: null } } : null,
  );
}
const staffReq = (method: string, body?: unknown) =>
  new Request("http://localhost/api/call-center/clinic-1/sheet-sync", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ctx = (clinicId: unknown = "clinic-1") => ({ params: Promise.resolve({ clinicId }) }) as never;
type H = (req: Request, ctx: never) => Promise<Response>;
// Typed loosely, like the other route tests (clinicRoute's union leaves `| undefined`).
const [getH, postH, patchH, deleteH] = [syncGET, syncPOST, syncPATCH, syncDELETE] as unknown as H[];
const STAFF: [string, H][] = [
  ["GET", getH],
  ["POST", postH],
  ["PATCH", patchH],
  ["DELETE", deleteH],
];

test("staff routes: the Import tab's guard (401, 403, 404, bad params)", async () => {
  for (const [role, status] of [[null, 401], ["CLINIC_ADMIN", 403], ["PROVIDER", 403]] as const) {
    session(role);
    for (const [m, h] of STAFF) assert.equal((await h(staffReq(m, m === "POST" || m === "PATCH" ? {} : undefined), ctx())).status, status, `${m} ${role}`);
  }
  session("CALL_AGENT", "agent-1");
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-1", isActive: true }));
  mock.method(prisma.callCenterAccess, "findUnique", async () => null);
  for (const [m, h] of STAFF) {
    assert.equal((await h(staffReq(m, m === "POST" || m === "PATCH" ? {} : undefined), ctx())).status, 404, `${m} without access`);
  }
  session("SUPER_ADMIN");
  for (const [m, h] of STAFF) assert.equal((await h(staffReq(m), ctx({ not: "" }))).status, 400, `${m} bad param`);
});

test("staff routes: make a key (shown once), set the style, turn it off; all audited without the key", async () => {
  session("CALL_AGENT", "agent-1");
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-1", isActive: true }));
  mock.method(prisma.callCenterAccess, "findUnique", async () => ({ clinicId: "clinic-1" }));
  const row = {
    id: "sync-1", tokenHint: "abcd", style: "detailed", sheetName: "Sheet", sheetUrl: null, createdAt: NOW, revokedAt: null as Date | null,
    lastPushAt: null, lastPullAt: null, lastError: null, rowsLinked: 12,
  };
  mock.method(prisma.clinicSheetSync, "findUnique", async () => row);
  mock.method(prisma.clinicSheetSync, "upsert", async (a: { create: Row }) => ({ ...row, tokenHint: a.create.tokenHint, style: a.create.style }));
  mock.method(prisma.clinicSheetSync, "updateMany", async (a: { data: Row }) => {
    Object.assign(row, a.data);
    return { count: 1 };
  });

  const made = await postH(staffReq("POST", { style: "simple" }), ctx());
  assert.equal(made.status, 200);
  const { key, sync } = await made.json();
  assert.ok(isWellFormedSheetKey(key));
  assert.equal(sync.style, "simple");
  assert.equal(sync.tokenHint, key.slice(-4));
  assert.ok(!("tokenHash" in sync));

  assert.equal((await patchH(staffReq("PATCH", { style: "fancy" }), ctx())).status, 400);
  assert.equal((await patchH(staffReq("PATCH", { style: "simple" }), ctx())).status, 200);
  assert.equal((await deleteH(staffReq("DELETE"), ctx())).status, 200);
  const got = await (await getH(staffReq("GET"), ctx())).json();
  assert.equal(got.sync.state, "revoked");

  assert.deepEqual(db.audits.map((a) => a.action), ["sheet_sync.key_created", "sheet_sync.style_set", "sheet_sync.key_revoked"]);
  assert.ok(!JSON.stringify(db.audits).includes(key));
  assert.equal(db.audits[0].actorId, "agent-1");
});

test("events: the sheet sync card's taps are accepted with a short code only", async () => {
  session("CALL_AGENT", "agent-1");
  const post = (body: unknown) =>
    eventsPOST(new Request("http://localhost/api/call-center/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  for (const action of ["ui.sheet_sync.copy_script", "ui.sheet_sync.copy_key", "ui.sheet_sync.style_change", "ui.sheet_sync.error"]) {
    assert.equal((await post({ action, clinicId: "clinic-1", detail: "simple" })).status, 200, action);
  }
  assert.equal((await post({ action: "ui.sheet_sync.error", detail: "Ana Test called" })).status, 400);
  assert.equal(JSON.parse(db.audits[2].metadata as string).detail, "simple");
});

test("events: a desk error keeps its message but not phone numbers", async () => {
  session("CALL_AGENT", "agent-1");
  const res = await eventsPOST(
    new Request("http://localhost/api/call-center/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "ui.call_desk.error", clinicId: "clinic-1", detail: "dial: Couldn't reach +15550100101" }),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(db.audits.at(-1)!.metadata as string).detail, "dial: Couldn't reach +#");
});
