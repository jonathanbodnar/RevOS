/**
 * The Google Apps Script (sheet-sync-script.ts), run in node against a fake
 * spreadsheet and a fake RevOS API: connect, set up, push, pull, edit marks,
 * notes, and the safety checks. Made-up people and 555-01xx numbers only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sheetSyncBaseUrl, sheetSyncScript, SCRIPT_VERSION } from "./sheet-sync-script";

const KEY = "rvs_" + "A".repeat(43);
const BASE = "https://revos.example.test";

// ── A small fake of the Apps Script services the script uses ───────────────

type Value = string | number | boolean | Date;

class FakeSheet {
  cells = new Map<string, Value>();
  hidden = new Set<number>();
  merged: { r: number; c: number; nr: number; nc: number }[] = [];
  validation: { list: string[]; allowInvalid: boolean } | null = null;
  rules: FakeRule[] = [];
  maxRows = 1000;
  maxCols = 26;
  constructor(public name: string, public id: number, rows: Value[][] = []) {
    rows.forEach((r, i) => r.forEach((v, j) => this.put(i + 1, j + 1, v)));
  }
  put(r: number, c: number, v: Value | null | undefined) {
    if (v === "" || v == null) this.cells.delete(`${r},${c}`);
    else this.cells.set(`${r},${c}`, v);
  }
  get(r: number, c: number): Value {
    return this.cells.get(`${r},${c}`) ?? "";
  }
  getName() { return this.name; }
  getSheetId() { return this.id; }
  getLastRow() { let m = 0; for (const k of this.cells.keys()) m = Math.max(m, Number(k.split(",")[0])); return m; }
  getLastColumn() { let m = 0; for (const k of this.cells.keys()) m = Math.max(m, Number(k.split(",")[1])); return m; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxCols; }
  insertRowsAfter(_after: number, n: number) { this.maxRows += n; }
  insertColumnsAfter(_after: number, n: number) { this.maxCols += n; }
  hideColumns(c: number) { this.hidden.add(c); }
  getRange(row: number, col: number, nr = 1, nc = 1) { return new FakeRange(this, row, col, nr, nc); }
  getConditionalFormatRules() { return this.rules.slice(); }
  setConditionalFormatRules(r: FakeRule[]) { this.rules = r; }
  /** Rows as text, for assertions. */
  row(r: number): string[] {
    return Array.from({ length: this.getLastColumn() }, (_, i) => String(this.get(r, i + 1)));
  }
  header(): string[] { return this.row(1); }
  col(name: string): number { return this.header().indexOf(name) + 1; }
}

class FakeRange {
  constructor(public sheet: FakeSheet, public r: number, public c: number, public nr: number, public nc: number) {}
  getValues(): Value[][] {
    return Array.from({ length: this.nr }, (_, i) => Array.from({ length: this.nc }, (_, j) => this.sheet.get(this.r + i, this.c + j)));
  }
  setValues(v: Value[][]) {
    assert.equal(v.length, this.nr, "setValues rows");
    v.forEach((row, i) => {
      assert.equal(row.length, this.nc, "setValues columns");
      row.forEach((x, j) => this.sheet.put(this.r + i, this.c + j, x));
    });
  }
  getRow() { return this.r; }
  getLastRow() { return this.r + this.nr - 1; }
  getColumn() { return this.c; }
  getLastColumn() { return this.c + this.nc - 1; }
  getNumColumns() { return this.nc; }
  getSheet() { return this.sheet; }
  getMergedRanges() {
    return this.sheet.merged.map((m) => ({
      getA1Notation: () => `${String.fromCharCode(64 + m.c)}${m.r}:${String.fromCharCode(64 + m.c + m.nc - 1)}${m.r + m.nr - 1}`,
      breakApart: () => { this.sheet.merged = this.sheet.merged.filter((x) => x !== m); },
    }));
  }
  getCell(i: number, j: number) { return new FakeRange(this.sheet, this.r + i - 1, this.c + j - 1, 1, 1); }
  getDataValidation() {
    const v = this.sheet.validation;
    return v ? { getCriteriaType: () => "VALUE_IN_LIST", getCriteriaValues: () => [v.list, true] } : null;
  }
  setDataValidation(rule: { list: string[]; allowInvalid: boolean }) { this.sheet.validation = rule; }
}

type FakeRule = { text: string; color: string; ranges: FakeRange[]; getBooleanCondition: () => unknown; getRanges: () => FakeRange[] };

type Api = (method: string, path: string, body: unknown) => { status: number; json: unknown };

function env(sheets: FakeSheet[], api: Api, opts: { promptKey?: string; tz?: string; standalone?: boolean } = {}) {
  const props = new Map<string, string>();
  const triggers: { handler: string; kind: string }[] = [];
  const toasts: string[] = [];
  const alerts: string[] = [];
  const calls: { method: string; path: string; body: unknown; auth: string }[] = [];
  const prompts: string[] = [];
  const tz = opts.tz ?? "America/Chicago";
  const ss = {
    getSheets: () => sheets,
    getActiveSheet: () => sheets[sheets.length - 1],
    getName: () => "St. Mary's Client Marketing Sheet",
    getUrl: () => "https://docs.google.com/spreadsheets/d/abc123/edit",
    getSpreadsheetTimeZone: () => tz,
    toast: (m: string) => toasts.push(m),
  };
  const ruleBuilder = () => {
    const r: Partial<FakeRule> = {};
    const b = {
      whenTextEqualTo: (t: string) => ((r.text = t), b),
      setBackground: (c: string) => ((r.color = c), b),
      setRanges: (x: FakeRange[]) => ((r.ranges = x), b),
      build: () => ({ ...r, getBooleanCondition: () => ({ getCriteriaType: () => "TEXT_EQ" }), getRanges: () => r.ranges }) as FakeRule,
    };
    return b;
  };
  const triggerBuilder = (handler: string) => {
    const t = { handler, kind: "" };
    const b = {
      timeBased: () => ((t.kind = "time"), b),
      everyMinutes: () => b,
      forSpreadsheet: () => b,
      onEdit: () => ((t.kind = "edit"), b),
      create: () => triggers.push(t),
    };
    return b;
  };
  const globals = {
    SpreadsheetApp: {
      getActive: () => (opts.standalone ? null : ss),
      getActiveSheet: () => sheets[sheets.length - 1],
      getUi: () => ({
        createMenu: () => { const m = { addItem: () => m, addSeparator: () => m, addToUi: () => undefined }; return m; },
        prompt: (title: string) => (prompts.push(title), { getSelectedButton: () => "OK", getResponseText: () => opts.promptKey ?? KEY }),
        alert: (m: string, p?: unknown) => (alerts.push(typeof p === "string" ? `${m}\n${p}` : m), "YES"),
        ButtonSet: { OK_CANCEL: 1, YES_NO: 2 },
        Button: { OK: "OK", YES: "YES" },
      }),
      newDataValidation: () => {
        const v = { list: [] as string[], allowInvalid: false };
        const b = {
          requireValueInList: (l: string[]) => ((v.list = l), b),
          setAllowInvalid: (x: boolean) => ((v.allowInvalid = x), b),
          build: () => v,
        };
        return b;
      },
      newConditionalFormatRule: ruleBuilder,
      DataValidationCriteria: { VALUE_IN_LIST: "VALUE_IN_LIST" },
      BooleanCriteria: { TEXT_EQ: "TEXT_EQ" },
    },
    PropertiesService: {
      getDocumentProperties: () => ({
        getProperty: (k: string) => props.get(k) ?? null,
        setProperty: (k: string, v: string) => props.set(k, v),
        deleteProperty: (k: string) => props.delete(k),
      }),
    },
    LockService: { getDocumentLock: () => ({ tryLock: () => true, releaseLock: () => undefined }) },
    UrlFetchApp: {
      fetch: (url: string, o: { method: string; payload?: string; headers: { Authorization: string } }) => {
        assert.ok(url.startsWith(`${BASE}/api/sheet-sync/v1/`), url);
        const path = url.slice(`${BASE}/api/sheet-sync/v1/`.length);
        const body = o.payload ? JSON.parse(o.payload) : null;
        calls.push({ method: o.method, path, body, auth: o.headers.Authorization });
        const r = api(o.method, path, body);
        return { getResponseCode: () => r.status, getContentText: () => JSON.stringify(r.json) };
      },
    },
    Utilities: {
      formatDate: (d: Date, zone: string) => {
        const p = Object.fromEntries(
          new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
            .formatToParts(d)
            .map((x) => [x.type, x.value]),
        );
        return `${p.year}-${p.month}-${p.day} ${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
      },
    },
    ScriptApp: {
      newTrigger: triggerBuilder,
      getProjectTriggers: () => triggers.map((t) => ({ getHandlerFunction: () => t.handler, t })),
      deleteTrigger: (x: { t: { handler: string } }) => triggers.splice(triggers.indexOf(x.t as never), 1),
    },
  };
  const names = [
    "revosSetup", "revosCheckColumns", "revosFindMerged", "onOpen", "revosConnect", "revosSyncNow", "revosAutoSync", "revosTurnOn", "revosTurnOff", "revosDisconnect",
    "revosSetUpStatus", "revosOnEdit", "phoneKey_", "group_",
  ];
  const fns = new Function(...Object.keys(globals), `${sheetSyncScript(BASE)}\nreturn { ${names.join(", ")} };`)(
    ...Object.values(globals),
  ) as Record<string, (...a: unknown[]) => unknown>;
  return { fns, props, triggers, toasts, alerts, calls, prompts };
}

/** An edit event the way Apps Script hands it to revosOnEdit. */
function edit(sheet: FakeSheet, row: number, col: number, value: Value, rows = 1, cols = 1) {
  sheet.put(row, col, value);
  return { range: sheet.getRange(row, col, rows, cols) };
}

const ST_MARYS_HEADER = ["Last name", "First name", "Nickname", "ID", "Email", "Mobile phone", "Home phone", "Work phone", "Status", "Caller", "Date of last call", "Notes"];

function stMarys(rows: Value[][]) {
  return [
    new FakeSheet("Status ", 1, [["Status"], ["Attempt 1"]]),
    new FakeSheet("Protocol", 2, [["Step", "Phone"], ["1", "x"]]),
    new FakeSheet("Contacts", 3, [ST_MARYS_HEADER, ...rows]),
  ];
}

/** A fake RevOS: ids by phone, pull pages from a queue. */
function fakeRevos() {
  const pushes: { rows: Record<string, unknown>[]; sheetName?: string }[] = [];
  const pulls: string[] = [];
  const pages: unknown[] = [];
  const events: string[] = [];
  const api: Api = (method, path, body) => {
    if (path === "event") {
      const b = body as { action: string; detail?: string };
      events.push(b.detail ? `${b.action}:${b.detail}` : b.action);
      return { status: 200, json: { ok: true } };
    }
    if (path === "config") {
      return { status: 200, json: { clinicName: "St. Mary's", style: "detailed", statuses: ["Attempt 1", "Attempt 2", "Call Back", "Booked", "Do Not Call"], timezone: "America/Chicago" } };
    }
    if (path === "push") {
      const b = body as { rows: Record<string, unknown>[]; sheetName?: string };
      pushes.push(b);
      return {
        status: 200,
        json: {
          rows: b.rows.map((r) => {
            const phone = String((r.phones as string[])[0] ?? "").replace(/\D/g, "").slice(-10);
            return { row: r.row, leadId: r.leadId ?? (phone ? `L${phone}` : null), created: !r.leadId };
          }),
          counts: { created: b.rows.filter((r) => !r.leadId).length, updated: b.rows.filter((r) => r.leadId).length },
        },
      };
    }
    if (path.startsWith("pull")) {
      pulls.push(path);
      return { status: 200, json: pages.shift() ?? { leads: [], next: "cur-end", more: false } };
    }
    return { status: 404, json: { error: `unknown ${method} ${path}` } };
  };
  return { api, pushes, pulls, pages, events };
}

function pulled(over: Record<string, unknown>) {
  return {
    leadId: "L5550100101", phone: "5550100101", firstName: "Ana", lastName: "Test", email: null,
    status: "Attempt 1", stage: "cycle", caller: null, lastCalled: null, calls: 0, answered: 0, booked: 0,
    appointment: null, callback: null, newNotes: [], ...over,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("the script parses as JavaScript and carries RevOS's address and version", () => {
  const script = sheetSyncScript("https://revosportal.com/");
  assert.doesNotThrow(() => new Function(script));
  assert.ok(script.includes('var REVOS_URL = "https://revosportal.com";'));
  assert.ok(script.includes(`(version ${SCRIPT_VERSION})`));
  assert.ok(!script.includes("__REVOS_BASE_URL__"));
  // Regex escapes survive (String.raw).
  assert.ok(script.includes("replace(/\\D/g"));
  const before = process.env.NEXT_PUBLIC_APP_URL;
  process.env.NEXT_PUBLIC_APP_URL = "https://dev.revosportal.com/";
  assert.equal(sheetSyncBaseUrl("http://localhost:3000"), "https://dev.revosportal.com");
  if (before === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
  else process.env.NEXT_PUBLIC_APP_URL = before;
});

test("phone cells: numbers and text both key on the last 10 digits", () => {
  const { fns } = env([], () => ({ status: 200, json: {} }));
  assert.equal(fns.phoneKey_(5550100101), "5550100101");
  assert.equal(fns.phoneKey_("+1 (555) 010-0101"), "5550100101");
  assert.equal(fns.phoneKey_("555-010-0101 x12"), "5550100101");
  assert.equal(fns.phoneKey_("555-0100 / 555-010-0102"), "5550100102");
  assert.equal(fns.phoneKey_("call me"), "");
});

test("connect finds the contacts tab, adds the sync columns at the end and hides two", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  const contacts = sheets[2];
  assert.deepEqual(contacts.header(), [...ST_MARYS_HEADER, "Appointment", "Call back", "RevOS ID", "RevOS edited"]);
  assert.deepEqual([...contacts.hidden].sort(), [15, 16]);
  assert.equal(e.props.get("REVOS_KEY"), KEY);
  assert.equal(e.props.get("REVOS_URL"), BASE);
  assert.ok(e.alerts[0].includes("Connected to St. Mary's"));
  assert.deepEqual(e.triggers.map((t) => t.handler), ["revosOnEdit"]);
  // Connect registers the sheet's name and link with an empty push.
  assert.deepEqual(revos.pushes[0], { sheetName: "St. Mary's Client Marketing Sheet", sheetUrl: "https://docs.google.com/spreadsheets/d/abc123/edit", rows: [] });
  assert.ok(e.calls.every((c) => c.auth === `Bearer ${KEY}`));
  assert.deepEqual(revos.events, ["connect"]);
});

test("setup from the editor: one run connects, sets up the status column and turns on automatic sync", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "Attempt 1", "", "", ""]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosSetup();
  assert.equal(e.props.get("REVOS_KEY"), KEY);
  assert.equal(e.alerts.length, 1, "one box at the end, no 'Next:' box: setup does the next steps itself");
  assert.match(e.alerts[0], /^RevOS is set up and syncing every 5 minutes/);
  assert.match(e.alerts[0], /Phone: "Mobile phone", 1 of 1 rows filled/);
  assert.ok(e.toasts.some((t) => t.startsWith("Connected to St. Mary's")));
  assert.ok(sheets[2].validation, "Status dropdown set up");
  assert.deepEqual(e.triggers.map((t) => t.handler).sort(), ["revosAutoSync", "revosOnEdit"]);
  // The first sync ran: the row went to RevOS and got its RevOS ID.
  assert.equal(revos.pushes.at(-1)?.rows.length, 1);
  assert.equal(sheets[2].get(2, sheets[2].col("RevOS ID")), "L5550100101");
  assert.deepEqual(revos.events, ["connect", "set_up_status", "turn_on", "setup:v8_names_split"]);
});

test("setup again after updating the script keeps the saved key; a key RevOS turned off is asked for again", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosSetup();
  assert.equal(e.prompts.length, 1);
  e.fns.revosSetup();
  assert.equal(e.prompts.length, 1, "no second prompt: the saved key still works");
  assert.match(e.alerts.at(-1)!, /RevOS is set up/);
  // RevOS turned the key off: config answers 401, so setup asks for a new one.
  const off = env(sheets, (m, path, body) => (path === "config" && !off.prompts.length ? { status: 401, json: { error: "off" } } : revos.api(m, path, body)));
  for (const [k, v] of e.props) off.props.set(k, v);
  off.fns.revosSetup();
  assert.equal(off.prompts.length, 1);
});

test("check columns: each field's column title and how many rows have a value, then the titles not used", () => {
  const crm = new FakeSheet("Clients", 3, [
    ["Guest Id", "Guest First Name", "Guest Last Name", "Mobile Number", "Status", "Gender", "Center"],
    ["g-1", "", "", "555-010-0101", "", "F", "Plano"],
    ["g-2", "Ana", "Test", "555-010-0102", "", "F", "Plano"],
  ]);
  const e = env([crm], fakeRevos().api);
  e.fns.revosConnect();
  e.fns.revosCheckColumns();
  const msg = e.alerts.at(-1)!;
  assert.match(msg, /^Tab "Clients", header row 1:/);
  assert.match(msg, /Phone: "Mobile Number", 2 of 2 rows filled/);
  assert.match(msg, /First name: "Guest First Name", 1 of 2 rows filled/);
  assert.match(msg, /Last name: "Guest Last Name", 1 of 2 rows filled/);
  assert.match(msg, /CRM ID: "Guest Id", 2 of 2 rows filled/);
  assert.match(msg, /Notes: not found/);
  assert.match(msg, /Columns not used: "Gender", "Center"/);
  assert.ok(!msg.includes("Ana") && !msg.includes("555-010"), "titles and counts only");
});

test("setup from a script that isn't attached to a sheet says where to paste it", () => {
  const e = env([], fakeRevos().api, { standalone: true });
  assert.throws(() => e.fns.revosSetup(), /isn't attached to a sheet/);
});

test("setup stops at a bad key: nothing else changes", () => {
  const sheets = stMarys([]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api, { promptKey: "not-a-key" });
  e.fns.revosSetup();
  assert.equal(e.props.size, 0);
  assert.equal(e.triggers.length, 0);
  assert.equal(sheets[2].validation, null);
  assert.equal(revos.pushes.length, 0);
  assert.ok(e.alerts[0].includes("doesn't look like a RevOS sync key"));
});

test("the contacts tab is found below title rows, with headers like Phone # and Lead Status", () => {
  const master = new FakeSheet("MASTER", 3, [
    ["Call list"],
    [],
    ["Total", 0],
    [],
    [],
    ["Last name", "First name", "Phone #", "Lead Status", "Notes"],
    ["Test", "Ana", "555-010-0101", "Attempt 1", ""],
  ]);
  const sheets = [new FakeSheet("Status ", 1, [["Status"], ["Attempt 1"]]), master];
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  assert.ok(e.alerts[0].includes("Connected to"), e.alerts[0]);
  assert.deepEqual(master.row(6), ["Last name", "First name", "Phone #", "Lead Status", "Notes", "Appointment", "Call back", "RevOS ID", "RevOS edited"]);
  e.fns.revosSyncNow();
  const sent = revos.pushes.at(-1)!.rows[0];
  assert.deepEqual(sent.phones, ["555-010-0101"]);
  assert.equal(sent.status, "Attempt 1");
  assert.equal(sent.row, 7);
});

test("no contacts tab: the error says what each tab's top looks like, never a row of contact details", () => {
  const sheets = [
    new FakeSheet("Status ", 1, [["Status"], ["Attempt 1"]]),
    new FakeSheet("MASTER", 2, [["Visit date", "Provider", "Result"]]),
    new FakeSheet("Data", 3, [["Ana Test", "ana@example.com", "555-010-0101"]]),
    new FakeSheet("Blank", 4),
  ];
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  const msg = e.alerts[0];
  assert.match(msg, /couldn't find the contacts tab/);
  assert.match(msg, /"MASTER": row 1 has Visit date \| Provider \| Result \(no phone column, no Status column\)/);
  assert.match(msg, /"Data": row 1 looks like contact details/);
  assert.match(msg, /"Blank": empty/);
  assert.match(msg, /"Status ": skipped/);
  assert.ok(!msg.includes("ana@example.com") && !msg.includes("555-010-0101") && !msg.includes("Ana Test"), "no contact details in the message");
  assert.equal(e.props.get("REVOS_KEY"), undefined, "the key isn't kept when connecting fails");
  assert.deepEqual(revos.events, ["error:no_tab"], "the failure is reported (a code only)");
});

test("a sheet pasted from a CRM export: Firstname / Lastname / Phone / Lead Status / Comments are read", () => {
  const crm = new FakeSheet("Clients", 3, [
    ["Client ID", "Firstname", "Lastname", "Email", "Phone", "Lead Status", "Comments", "Last Call Date"],
    ["C-1", "Ana", "Test", "ana@example.com", "555-010-0101", "Attempt 1", "left a message", "2026-12-01"],
  ]);
  const revos = fakeRevos();
  const e = env([crm], revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const sent = revos.pushes.at(-1)!.rows[0];
  assert.deepEqual(
    [sent.externalId, sent.firstName, sent.lastName, sent.email, sent.phones, sent.status, sent.notes, sent.lastCalled],
    ["C-1", "Ana", "Test", "ana@example.com", ["555-010-0101"], "Attempt 1", "left a message", "2026-12-01"],
  );
});

test("one name column (Client Name) is split into first and last name", () => {
  const sheet = new FakeSheet("Leads", 3, [
    ["Client Name", "Phone Number", "Status"],
    ["Test, Ana", "555-010-0101", ""],
    ["Ben Example Jr", "555-010-0102", ""],
  ]);
  const revos = fakeRevos();
  const e = env([sheet], revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const rows = revos.pushes.at(-1)!.rows;
  assert.deepEqual([rows[0].firstName, rows[0].lastName], ["Ana", "Test"]);
  assert.deepEqual([rows[1].firstName, rows[1].lastName], ["Ben", "Example Jr"]);
});

test("a Client ID column full of names (Kalós & Muse's MASTER tab) is read as the name column", () => {
  const header = ["Client ID", "Email", "Phone", "Disposition", "CC Rep", "Date Given"];
  const master = new FakeSheet("MASTER", 1, [
    header,
    ["Ana Test", "ana@example.test", 15550100101, "", "Rep A", "12/15"],
    ["Ben Sample", "", 15550100102, "", "Rep A", "12/15"],
    ["April \u201cDee\u201d Example", "", 15550100103, "", "Rep B", "12/15"],
    ["Cy Nophone", "", "", "", "", ""],
  ]);
  const rep = new FakeSheet("Rep A", 2, [header, ["Ana Test", "", 15550100101, "", "", ""]]);
  const revos = fakeRevos();
  const e = env([master, rep], revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const rows = revos.pushes.at(-1)!.rows;
  assert.deepEqual(rows.map((r) => [r.firstName, r.lastName, r.externalId]), [
    ["Ana", "Test", null],
    ["Ben", "Sample", null],
    ["April", "\u201cDee\u201d Example", null],
  ]);
  e.fns.revosCheckColumns();
  assert.match(String(e.alerts.at(-1)), /Name \(one column\): "Client ID", 4 of 4 rows filled/);

  // Leads an older script linked without names (it read the column as a CRM
  // ID): every row goes once more, now with the names.
  e.props.set("REVOS_FILL", "email,externalId");
  const before = revos.pushes.length;
  e.fns.revosSyncNow();
  const again = revos.pushes.slice(before).flatMap((p) => p.rows);
  assert.equal(again.length, 3);
  assert.deepEqual([again[0].leadId, again[0].firstName, again[0].lastName, again[0].externalId], ["L5550100101", "Ana", "Test", null]);
});

test("names under Client ID next to a hidden column of real IDs (Kalós & Muse, Dec 16) are read as names", () => {
  for (const idHeader of ["ID", "Client ID"]) {
    const header = [idHeader, "Client ID", "Email", "Phone", "Disposition", "CC Rep", "Date Given"];
    const master = new FakeSheet("MASTER", 1, [
      header,
      ["08cf0000-0000-4000-8000-000000000001", "Ana Test", "ana@example.test", 15550100101, "", "Rep A", "12/15"],
      ["08cf0000-0000-4000-8000-000000000002", "Ben Sample", "", 15550100102, "", "Rep A", "12/15"],
      ["08cf0000-0000-4000-8000-000000000003", "Cy Example", "", 15550100103, "", "Rep B", "12/15"],
    ]);
    master.hidden.add(1);
    const revos = fakeRevos();
    const e = env([master], revos.api);
    e.fns.revosSetup();
    const rows = revos.pushes.at(-1)!.rows;
    assert.deepEqual(rows.map((r) => [r.firstName, r.lastName, r.externalId]), [
      ["Ana", "Test", "08cf0000-0000-4000-8000-000000000001"],
      ["Ben", "Sample", "08cf0000-0000-4000-8000-000000000002"],
      ["Cy", "Example", "08cf0000-0000-4000-8000-000000000003"],
    ], idHeader);
    assert.ok(revos.events.includes("setup:v8_names_one"), revos.events.join(","));
  }
});

test("a Client ID column of real IDs stays the CRM ID", () => {
  const sheet = new FakeSheet("Contacts", 1, [
    ["Client ID", "First name", "Phone", "Status"],
    ["08cf0000-0000-4000-8000-000000000001", "Ana", 5550100101, ""],
  ]);
  const ids = new FakeSheet("Leads", 2, [
    ["Client ID", "Phone", "Status"],
    ["08cf0000-0000-4000-8000-000000000002", 5550100102, ""],
    ["C-7", 5550100103, ""],
    ["Ana Test", 5550100104, ""],
  ]);
  for (const [sheets, want] of [[[sheet], ["08cf0000-0000-4000-8000-000000000001", "Ana"]], [[ids], ["08cf0000-0000-4000-8000-000000000002", null]]] as const) {
    const revos = fakeRevos();
    const e = env([...sheets], revos.api);
    e.fns.revosConnect();
    e.fns.revosSyncNow();
    const r = revos.pushes.at(-1)!.rows[0];
    assert.deepEqual([r.externalId, r.firstName], want);
  }
});

test("when the script reads more fill-in columns than before, linked rows go once more (names, notes), then not again", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "Attempt 1", "", "", "spoke 12/1"]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  assert.equal(sheets[2].get(2, sheets[2].col("RevOS ID")), "L5550100101");
  // A sheet synced by an older script that didn't read names or notes.
  e.props.set("REVOS_FILL", "email,externalId");
  const before = revos.pushes.length;
  e.fns.revosSyncNow();
  const again = revos.pushes.slice(before).flatMap((p) => p.rows);
  assert.equal(again.length, 1, "the linked row is sent once more");
  assert.deepEqual([again[0].leadId, again[0].firstName, again[0].lastName], ["L5550100101", "Ana", "Test"]);
  assert.equal(again[0].notesEdited, true, "its notes come in once (RevOS keeps only lines it doesn't have)");
  assert.equal(again[0].statusEdited, false, "the desk's status is left alone");
  assert.equal(e.props.get("REVOS_FILL"), "firstName,lastName,email,externalId,notes");
  const after = revos.pushes.length;
  e.fns.revosSyncNow();
  assert.equal(revos.pushes.slice(after).flatMap((p) => p.rows).length, 0, "not again");
});

test("find merged cells: lists them by address on the open tab and unmerges them on Yes", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""]]);
  sheets[2].merged = [{ r: 1, c: 1, nr: 1, nc: 3 }, { r: 2, c: 12, nr: 2, nc: 1 }];
  const e = env(sheets, fakeRevos().api);
  e.fns.revosConnect();
  e.fns.revosFindMerged();
  assert.match(e.alerts.at(-1)!, /^Merged cells\n2 merged areas on "Contacts": A1:C1, L2:L3/);
  assert.equal(sheets[2].merged.length, 0, "unmerged");
  assert.match(e.toasts.at(-1)!, /Unmerged 2 areas/);
  e.fns.revosFindMerged();
  assert.match(e.alerts.at(-1)!, /^No merged cells on "Contacts"/);
});

test("a bad key is refused before anything is saved", () => {
  const e = env(stMarys([]), fakeRevos().api, { promptKey: "not-a-key" });
  e.fns.revosConnect();
  assert.equal(e.props.size, 0);
  assert.ok(e.alerts[0].includes("doesn't look like a RevOS sync key"));
});

test("sync: new rows are sent and get their RevOS ID; the desk's changes come back", () => {
  const sheets = stMarys([
    ["Test", "Ana", "", "", "", 5550100101, "", "", "Attempt 1", "", "", "called once"],
    ["Sample", "Ben", "", "C-7", "", "", "(555) 010-0102", "", "", "", "", ""],
    ["", "", "", "", "", "", "", "", "", "", "", ""],
    ["Nophone", "Cy", "", "", "", "", "", "", "Call Back", "", "", ""],
  ]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  revos.pages.push({
    leads: [
      pulled({ status: "Attempt 2", caller: "JW", lastCalled: "2026-12-02", calls: 2, newNotes: [{ day: "12/2", by: "JW", text: "left a voicemail" }] }),
      pulled({ leadId: "L5550100103", phone: "5550100103", firstName: "Dee", lastName: "Example", status: "Appointment Set via Phone", appointment: "2026-12-09 14:30" }),
    ],
    next: "cur-1",
    more: false,
  });
  e.fns.revosSyncNow();
  const c = sheets[2];

  // Pushed: the two rows with a phone (in column order, numbers as text).
  const push = revos.pushes[1];
  assert.equal(push.rows.length, 2);
  assert.deepEqual(push.rows.map((r) => [r.row, r.phones, r.leadId]), [[2, ["5550100101"], null], [3, ["(555) 010-0102"], null]]);
  assert.equal(push.rows[1].externalId, "C-7");
  assert.equal(push.rows[0].statusEdited, false);
  assert.equal(push.rows[0].notes, "called once");
  assert.equal((push as { via?: string }).via, "manual");
  assert.ok(revos.pulls[0].includes("via=manual"));

  assert.equal(c.get(2, c.col("RevOS ID")), "L5550100101");
  assert.equal(c.get(3, c.col("RevOS ID")), "L5550100102");
  // The desk's changes, found by RevOS ID.
  assert.equal(c.get(2, c.col("Status")), "Attempt 2");
  assert.equal(c.get(2, c.col("Caller")), "JW");
  assert.equal(c.get(2, c.col("Date of last call")), "2026-12-02");
  assert.equal(c.get(2, c.col("Notes")), "called once\n12/2 JW: left a voicemail");
  // A lead the sheet didn't have is added after the last row, never over it.
  assert.deepEqual(
    [c.get(6, c.col("Last name")), c.get(6, c.col("First name")), c.get(6, c.col("Mobile phone")), c.get(6, c.col("Status")), c.get(6, c.col("Appointment")), c.get(6, c.col("RevOS ID"))],
    ["Example", "Dee", "555-010-0103", "Appointment Set via Phone", "2026-12-09 14:30", "L5550100103"],
  );
  assert.equal(c.get(5, c.col("First name")), "Cy", "the row without a phone is untouched");
  assert.equal(e.props.get("REVOS_CURSOR"), "cur-1");
  assert.ok(e.toasts.at(-1)!.startsWith("Sent 2 rows (2 new, 0 changed). Got 2 updates from the desk, 1 new row added."));

  // The same note again isn't added twice; unchanged rows aren't pushed again.
  revos.pages.push({ leads: [pulled({ status: "Attempt 2", caller: "JW", newNotes: [{ day: "12/2", by: "JW", text: "left a voicemail" }] })], next: "cur-2", more: false });
  e.fns.revosSyncNow();
  assert.equal(revos.pushes.length, 2, "nothing new to push");
  assert.equal(c.get(2, c.col("Notes")), "called once\n12/2 JW: left a voicemail");
  assert.ok(revos.pulls.at(-1)!.includes("since=cur-1"));
});

test("edits are marked in the row and sent with what changed, then the mark clears", () => {
  const sheets = stMarys([["Test", "Ana", "", "", "", 5550100101, "", "", "Attempt 1", "", "", ""]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const c = sheets[2];
  const markCol = c.col("RevOS edited");

  e.fns.revosOnEdit(edit(c, 2, c.col("Status"), "Call Back"));
  e.fns.revosOnEdit(edit(c, 2, c.col("Notes"), "wants a call after 5"));
  assert.match(String(c.get(2, markCol)), /^\d{4}-\d{2}-\d{2}T.* SN$/);
  // Header and RevOS-only edits don't mark anything.
  e.fns.revosOnEdit(edit(c, 1, c.col("Caller"), "Caller"));
  e.fns.revosOnEdit({ range: c.getRange(2, c.col("RevOS ID")) });
  assert.match(String(c.get(2, markCol)), / SN$/);

  e.fns.revosSyncNow();
  const sent = revos.pushes.at(-1)!.rows;
  assert.equal(sent.length, 1);
  assert.deepEqual(
    [sent[0].leadId, sent[0].status, sent[0].statusEdited, sent[0].notesEdited, sent[0].appointmentEdited, sent[0].notes],
    ["L5550100101", "Call Back", true, true, false, "wants a call after 5"],
  );
  assert.equal(c.get(2, markCol), "", "mark cleared after the push");

  // A pasted block marks every row it covers, "other" for name columns.
  c.put(3, c.col("Mobile phone"), "555-010-0104");
  e.fns.revosOnEdit(edit(c, 2, 1, "Tester", 2, 2));
  assert.match(String(c.get(2, markCol)), / O$/);
  assert.match(String(c.get(3, markCol)), / O$/);
});

test("Calls, Answered and Booked never go down; blank names are filled, typed ones kept", () => {
  const header = ["Current Customer", "List", "First Name", "Last Name", "Phone", "Email", "Notes from YM", "Status", "Caller", "Calls", "Answered", "Booked", "Date of last call", "Notes"];
  const sheets = [new FakeSheet("CONTACTS", 9, [header, ["", "", "", "Typed", 5550100101, "", "", "Voicemail", "", 5, 1, 0, "", ""]])];
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  revos.pages.push({ leads: [pulled({ firstName: "Ana", lastName: "Other", email: "ana@example.test", status: "Voicemail", calls: 2, answered: 0, booked: 1 })], next: "n", more: false });
  e.fns.revosSyncNow();
  const c = sheets[0];
  assert.deepEqual([c.get(2, 10), c.get(2, 11), c.get(2, 12)], [5, 1, 1]);
  assert.deepEqual([c.get(2, 3), c.get(2, 4), c.get(2, 6)], ["Ana", "Typed", "ana@example.test"]);
  // "Notes from YM" is the clinic's column: left alone; "Notes" is ours.
  assert.equal(c.col("Notes"), 14);
});

test("rows sorted before a pull reads the sheet: changes still land on the right person", () => {
  const sheets = stMarys([
    ["A", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""],
    ["B", "Ben", "", "", "", 5550100102, "", "", "", "", "", ""],
  ]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const c = sheets[2];
  const swap = () => {
    const r2 = c.row(2), r3 = c.row(3);
    r3.forEach((v, i) => c.put(2, i + 1, v));
    r2.forEach((v, i) => c.put(3, i + 1, v));
  };
  const e2 = env(sheets, (m, p, b) => {
    if (!p.startsWith("pull")) return revos.api(m, p, b);
    swap(); // someone sorts while RevOS answers
    return { status: 200, json: { leads: [pulled({ status: "Do Not Call" })], next: "after-sort", more: false } };
  });
  for (const [k, v] of e.props) e2.props.set(k, v);
  e2.fns.revosSyncNow();
  assert.equal(c.get(3, c.col("First name")), "Ana");
  assert.equal(c.get(3, c.col("Status")), "Do Not Call");
  assert.equal(c.get(2, c.col("Status")), "");
  assert.equal(e2.props.get("REVOS_CURSOR"), "after-sort");
});

test("rows moved while a pull writes: nothing is written and the cursor stays", () => {
  const sheets = stMarys([
    ["A", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""],
    ["B", "Ben", "", "", "", 5550100102, "", "", "", "", "", ""],
  ]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  e.fns.revosSyncNow();
  const c = sheets[2];
  const cursor = e.props.get("REVOS_CURSOR");
  // The sort lands right after the pull reads the rows.
  let armed = false;
  const getRange = c.getRange.bind(c);
  c.getRange = (row: number, col: number, nr = 1, nc = 1) => {
    const range = getRange(row, col, nr, nc);
    if (!armed || row !== 2 || nr < 2) return range;
    const read = range.getValues.bind(range);
    range.getValues = () => {
      const v = read();
      armed = false;
      const r2 = c.row(2), r3 = c.row(3);
      r3.forEach((x, i) => c.put(2, i + 1, x));
      r2.forEach((x, i) => c.put(3, i + 1, x));
      return v;
    };
    return range;
  };
  const e2 = env(sheets, (m, p, b) => {
    if (!p.startsWith("pull")) return revos.api(m, p, b);
    armed = true;
    return { status: 200, json: { leads: [pulled({ status: "Do Not Call" })], next: "moved", more: false } };
  });
  for (const [k, v] of e.props) e2.props.set(k, v);
  e2.fns.revosSyncNow();
  assert.ok(e2.alerts.at(-1)!.includes("Rows moved while syncing"));
  assert.deepEqual(revos.events.slice(-1), ["error:rows_moved"]);
  assert.equal(e2.props.get("REVOS_CURSOR"), cursor);
  assert.notEqual(c.get(2, c.col("Status")), "Do Not Call");
  assert.notEqual(c.get(3, c.col("Status")), "Do Not Call");
});

test("RevOS errors are shown in plain words", () => {
  const sheets = stMarys([["A", "Ana", "", "", "", 5550100101, "", "", "", "", "", ""]]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  const e2 = env(sheets, () => ({ status: 401, json: { error: "This sync key isn't valid or was turned off." } }));
  for (const [k, v] of e.props) e2.props.set(k, v);
  e2.fns.revosSyncNow();
  assert.equal(e2.alerts.at(-1), "RevOS: This sync key isn't valid or was turned off.");
});

test("set up status column: the sheet's own words plus RevOS's, colored by group", () => {
  const sheets = stMarys([
    ["A", "Ana", "", "", "", 5550100101, "", "", "Booked ", "", "", ""],
    ["B", "Ben", "", "", "", 5550100102, "", "", "Lost - Unable to Contact", "", "", ""],
  ]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  const c = sheets[2];
  c.rules = [{ text: "x", color: "#000", ranges: [c.getRange(2, 1)], getBooleanCondition: () => null, getRanges: () => [c.getRange(2, 1)] }];
  e.fns.revosSetUpStatus();
  assert.deepEqual(revos.events, ["connect", "set_up_status"]);
  assert.deepEqual(c.validation, {
    list: ["Attempt 1", "Attempt 2", "Call Back", "Booked ", "Do Not Call", "Lost - Unable to Contact"],
    allowInvalid: true,
  });
  const colors = Object.fromEntries(c.rules.filter((r) => r.text !== "x").map((r) => [r.text, r.color]));
  assert.deepEqual(colors, {
    "Attempt 1": "#fff2cc",
    "Attempt 2": "#fff2cc",
    "Call Back": "#d9d2e9",
    "Booked ": "#d9ead3",
    "Do Not Call": "#f4cccc",
    "Lost - Unable to Contact": "#e8e8e8",
  });
  assert.ok(c.rules.some((r) => r.text === "x"), "the sheet's other color rules stay");
  // Running it again replaces its own rules instead of stacking them.
  e.fns.revosSetUpStatus();
  assert.equal(c.rules.length, 7);
  assert.equal(e.fns.group_("Booked then cancelled"), "cancelled");
  assert.equal(e.fns.group_("Front desk to text"), "cancelled");
  assert.equal(e.fns.group_("Wrong Number"), "out");
  assert.equal(e.fns.group_("Not a good time"), "callback");
  assert.equal(e.fns.group_("Not Called Yet"), null);
});

test("automatic sync: on adds a 5-minute timer and the edit marker once; off and disconnect remove them", () => {
  const sheets = stMarys([]);
  const revos = fakeRevos();
  const e = env(sheets, revos.api);
  e.fns.revosConnect();
  e.fns.revosTurnOn();
  e.fns.revosTurnOn();
  assert.deepEqual(e.triggers.map((t) => t.handler).sort(), ["revosAutoSync", "revosOnEdit"]);
  e.fns.revosTurnOff();
  assert.deepEqual(e.triggers.map((t) => t.handler), ["revosOnEdit"]);
  e.fns.revosDisconnect();
  assert.equal(e.triggers.length, 0);
  assert.equal(e.props.size, 0);
  // Each menu item is reported (and the timer's syncs say so).
  assert.deepEqual(revos.events, ["connect", "turn_on", "turn_on", "turn_off", "disconnect"]);
  assert.ok(revos.pulls.every((p) => p.includes("via=manual")));
});
