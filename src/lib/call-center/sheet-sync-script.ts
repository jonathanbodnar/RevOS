/**
 * The Google Apps Script the call center team pastes into each clinic's
 * sheet (Extensions → Apps Script → Code.gs). Shown on the clinic's Import
 * tab with RevOS's address filled in. Plain V8 JavaScript, no libraries.
 *
 * Kept as text (String.raw, so regex backslashes survive) and checked by
 * sheet-sync-script.test.ts, which runs it against a fake spreadsheet.
 * Bump SCRIPT_VERSION when it changes, so the page can say a sheet is behind.
 */

export const SCRIPT_VERSION = 8;

/** RevOS's public address for the script: NEXT_PUBLIC_APP_URL, else NEXTAUTH_URL, else the request origin. */
export function sheetSyncBaseUrl(origin?: string | null): string {
  return (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || origin || "").replace(/\/+$/, "");
}

/** The script with RevOS's address filled in. */
export function sheetSyncScript(baseUrl: string): string {
  return SCRIPT.replace('"__REVOS_BASE_URL__"', JSON.stringify(baseUrl.replace(/\/+$/, ""))).replaceAll(
    "__SCRIPT_VERSION__",
    String(SCRIPT_VERSION),
  );
}

const SCRIPT = String.raw`/**
 * RevOS <-> Google Sheet sync (version __SCRIPT_VERSION__).
 * @OnlyCurrentDoc
 *
 * 1. Paste this over everything in Code.gs and click Save.
 * 2. In the bar above, pick revosSetup (it's the first one) and click Run.
 *    The first time, Google asks for permission: Review permissions, pick
 *    your account, then Advanced > Go to ... (unsafe) > Allow.
 * 3. Switch to the sheet's tab and paste the sync key from RevOS (the
 *    clinic's Import tab). That connects the sheet, sets up the Status
 *    column and turns on automatic sync. After that, use the RevOS menu.
 *    Updating the script later: paste over this and Save. Running setup
 *    again keeps the saved key (it asks only if RevOS turned the key off).
 *
 * - Sends RevOS the rows people add (any row with a phone and no RevOS ID) and
 *   the rows people change (marked in the hidden "RevOS edited" column).
 * - Brings back what the call desk changed: Status, Caller, Date of last call,
 *   Calls / Answered / Booked, Appointment, Call back, and new desk notes.
 * - Never deletes or reorders your rows or columns. It only adds Appointment,
 *   Call back, RevOS ID and RevOS edited at the end (the last two hidden).
 *
 * The sync key is saved in this spreadsheet's document properties. Anyone who
 * can edit the sheet and opens Apps Script can see it.
 */

var REVOS_URL = "__REVOS_BASE_URL__";
var P_KEY = "REVOS_KEY", P_URL = "REVOS_URL", P_CURSOR = "REVOS_CURSOR", P_TAB = "REVOS_TAB", P_FILL = "REVOS_FILL";
var ID_HEADER = "RevOS ID", EDITED_HEADER = "RevOS edited";
var PUSH_CHUNK = 400;
// Apps Script stops a run at 6 minutes; stop early and continue next time.
var TIME_BUDGET_MS = 4.5 * 60 * 1000;
var VERSION = __SCRIPT_VERSION__;

// Header names (any case) for each column the sync reads or writes.
var ALIASES = {
  lastName: ["last name", "last", "surname"], firstName: ["first name", "first"],
  externalId: ["id", "client id", "crm id"], email: ["email", "e-mail", "email address"],
  // Phones in this order: mobile first, then home, then work.
  mobile: ["mobile phone", "mobile", "phone", "cell", "cell phone", "phone number"],
  home: ["home phone"], work: ["work phone"],
  status: ["status"], caller: ["caller"], notes: ["notes", "note"],
  lastCall: ["date of last call", "last call", "last called"],
  calls: ["calls"], answered: ["answered"], booked: ["booked"],
  appointment: ["appointment", "appt"], callback: ["call back", "callback"],
  revosId: ["revos id"], edited: ["revos edited"]
};

// When no header matches exactly (a sheet pasted from a CRM export:
// "Firstname", "Client Name", "Phone #", "Lead Status", "Comments"), the same
// rules as RevOS's file importer: [field, patterns, deny, prefer]. Each field
// takes the first free column the first matching pattern finds.
var GUESS = [
  ["mobile", [/phone/, /mobile/, /cell/, /number/, /telephone|^tel\b/],
    /type|\bext\b|extension|country|opt.?(in|out)|consent|permission|verified|status|date|member|invoice|account|card|record|zip|postal|\bid\b|count/, /mobile|cell/],
  ["email", [/^e-?mail( address)?$/, /e-?mail/], /opt|consent|status|verified|bounce|unsub/],
  ["firstName", [/^first/, /first ?name/], /visit|seen|date|appoint|call|contact|time/],
  ["lastName", [/^last ?name$/, /last ?name/, /surname/, /family ?name/]],
  ["fullName", [/^name$/, /full ?name/, /name/, /patient/, /client/, /^(guest|lead|contact|customer)$/],
    /clinic|cent(er|re)|location|provider|staff|employee|campaign|business|company|practice|referr|form|ad ?set|user ?name|file|\b(id|code|number|no)\b|#|date|status|first|last|e-?mail|phone/],
  ["status", [/^status$/, /status/, /stage/, /disposition/, /outcome/], /marital|e-?mail|sms|text|payment|invoice|membership|account/],
  ["lastCall", [/last.*call/, /call.*date/, /date.*call/, /last contact/, /last ?(attempt|dial)/]],
  ["notes", [/^notes?$/, /^call notes?/, /comment/, /note/]],
  ["externalId", [/^id$/, /^(guest|client|patient|lead|contact|customer|member) ?(id|code|#|number)$/, /external ?id/, /crm ?id/, /record ?(id|#)/, /^code$/, /\bid$/],
    /phone|e-?mail|cent(er|re)|location|provider|staff|invoice|appointment|card/]
];
// Fields RevOS fills blanks from on a lead it already has. When a newer
// script reads more of them, every linked row is sent once more.
var FILL_FIELDS = ["firstName", "lastName", "fullName", "email", "externalId", "notes"];
// How far down a tab the header row may be (title or totals rows above it).
var HEADER_ROWS = 30;

// Status colors by group (Set up status column).
var COLORS = { booked: "#d9ead3", trying: "#fff2cc", callback: "#d9d2e9", lost: "#e8e8e8", out: "#f4cccc", cancelled: "#fce5cd" };

// ---- Setup and menu ---------------------------------------------------------

/**
 * Start here: run this from the Apps Script editor. It doesn't need the RevOS
 * menu, so it works even before the sheet has been reloaded.
 */
function revosSetup() {
  if (!SpreadsheetApp.getActive()) {
    throw new Error("This script isn't attached to a sheet. Open the clinic's Google Sheet, go to Extensions > Apps Script there, and paste the script into that project.");
  }
  onOpen();
  // A saved key RevOS still accepts is kept: updating the script never asks again.
  if (!savedKeyWorks_() && !revosConnect(true)) return;
  if (!revosSetUpStatus()) return;
  if (revosTurnOn()) {
    track_("setup", setupDetail_());
    alert_("RevOS is set up and syncing every 5 minutes.\n\n" + describeColumns_());
  }
}

/** A key is saved and RevOS still accepts it. False when RevOS turned it off (ask for a new one). */
function savedKeyWorks_() {
  if (!props_().getProperty(P_KEY)) return false;
  try {
    api_("get", "config");
    return true;
  } catch (e) {
    if (e.code === "http_401") return false;
    throw e;
  }
}

/**
 * Merged cells stop rows being moved or sorted. RevOS > Find merged cells
 * lists them on the tab that's open (by address only) and offers to unmerge
 * them all; each area's text stays in its first cell.
 */
function revosFindMerged() {
  var ui = SpreadsheetApp.getUi();
  try {
    var sh = SpreadsheetApp.getActiveSheet();
    var merged = sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).getMergedRanges();
    track_("find_merged");
    if (!merged.length) {
      ui.alert("No merged cells on \"" + sh.getName() + "\". If rows still won't move, check Data > Protect sheets and ranges, and that whole rows are selected (click the row numbers).");
      return;
    }
    var where = merged.slice(0, 40).map(function (r) { return r.getA1Notation(); }).join(", ") + (merged.length > 40 ? ", …" : "");
    var msg = merged.length + " merged area" + (merged.length === 1 ? "" : "s") + " on \"" + sh.getName() + "\": " + where +
      "\n\nUnmerge them all? The text stays in the first cell of each area.";
    if (ui.alert("Merged cells", msg, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
    merged.forEach(function (r) { r.breakApart(); });
    toast_("Unmerged " + merged.length + " area" + (merged.length === 1 ? "" : "s") + ". Rows can be moved now.");
  } catch (e) {
    alert_(e.message);
  }
}

/** Which column each field is read from: RevOS > Check columns. */
function revosCheckColumns() {
  try {
    track_("check_columns", setupDetail_());
    alert_(describeColumns_());
  } catch (e) {
    alert_(e.message);
  }
}

/**
 * The contacts tab's header row as the script reads it: the column each field
 * comes from and how many rows have a value in it, then the titles it doesn't
 * use. Column titles and counts only, never a person's details.
 */
function describeColumns_() {
  var tab = findTab_(), c = tab.cols, data = readData_(tab);
  var header = tab.sheet.getRange(tab.headerRow, 1, 1, tab.width).getValues()[0];
  var title = function (col) { var t = cellText_(header[col - 1]).replace(/\s+/g, " ").trim(); return "\"" + (t.length > 30 ? t.slice(0, 29) + "…" : t) + "\""; };
  var filled = function (col) { var n = 0; for (var i = 0; i < data.length; i++) if (cellText_(data[i][col - 1]).trim()) n++; return n; };
  var fields = [["Phone", c.mobile || c.home || c.work], ["Status", c.status], ["First name", c.firstName], ["Last name", c.lastName],
    ["Name (one column)", c.fullName], ["Email", c.email], ["Notes", c.notes], ["CRM ID", c.externalId], ["Caller", c.caller], ["Date of last call", c.lastCall]];
  var used = {}, lines = [];
  fields.forEach(function (f) {
    if (f[0] === "Name (one column)" && !f[1] && (c.firstName || c.lastName)) return;
    if (f[1]) used[f[1]] = true;
    lines.push(f[0] + ": " + (f[1] ? title(f[1]) + ", " + filled(f[1]) + " of " + data.length + " rows filled" : "not found"));
  });
  [c.mobile, c.home, c.work, c.calls, c.answered, c.booked, c.appointment, c.callback, c.revosId, c.edited].forEach(function (col) { if (col) used[col] = true; });
  var other = [];
  for (var k = 1; k <= header.length; k++) if (!used[k] && cellText_(header[k - 1]).trim()) other.push(title(k));
  return "Tab \"" + tab.sheet.getName() + "\", header row " + tab.headerRow + ":\n" + lines.join("\n") +
    (other.length ? "\n\nColumns not used: " + other.slice(0, 30).join(", ") + (other.length > 30 ? ", …" : "") : "");
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu("RevOS")
    .addItem("Connect...", "revosConnect")
    .addItem("Sync now", "revosSyncNow")
    .addSeparator()
    .addItem("Turn on automatic sync", "revosTurnOn")
    .addItem("Turn off automatic sync", "revosTurnOff")
    .addItem("Set up status column", "revosSetUpStatus")
    .addItem("Check columns", "revosCheckColumns")
    .addItem("Find merged cells", "revosFindMerged")
    .addSeparator()
    .addItem("Disconnect", "revosDisconnect")
    .addToUi();
}

/** Saves and checks the key. True when connected. setup: called by revosSetup, which does the next steps itself. */
function revosConnect(setup) {
  var ui = SpreadsheetApp.getUi();
  var res = ui.prompt("Connect to RevOS", "Paste the sync key from the clinic's Import tab in RevOS (it starts with rvs_).", ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return false;
  var key = res.getResponseText().trim();
  if (!/^rvs_[A-Za-z0-9_-]{43}$/.test(key)) {
    ui.alert("That doesn't look like a RevOS sync key. Copy it again from RevOS.");
    return false;
  }
  var p = props_(), oldKey = p.getProperty(P_KEY);
  p.setProperty(P_KEY, key);
  p.setProperty(P_URL, REVOS_URL);
  try {
    var cfg = api_("get", "config");
    var tab = ensureColumns_(findTab_());
    var ss = SpreadsheetApp.getActive();
    api_("post", "push", { sheetName: ss.getName(), sheetUrl: ss.getUrl(), rows: [] });
    // A new connection starts the desk's changes from the beginning.
    p.deleteProperty(P_CURSOR);
    installEditTrigger_();
    track_("connect");
    if (setup === true) toast_("Connected to " + cfg.clinicName + " (tab \"" + tab.sheet.getName() + "\"). Setting up the Status column and automatic sync...");
    else ui.alert("Connected to " + cfg.clinicName + " (tab \"" + tab.sheet.getName() + "\").\n\nNext: RevOS > Set up status column, then RevOS > Turn on automatic sync.");
    return true;
  } catch (e) {
    track_("error", errorCode_(e));
    if (oldKey) p.setProperty(P_KEY, oldKey); else p.deleteProperty(P_KEY);
    ui.alert(e.message);
    return false;
  }
}

function revosSyncNow() {
  try {
    var s = sync_(true);
    if (s) toast_(summary_(s));
  } catch (e) {
    track_("error", errorCode_(e));
    alert_(e.message);
  }
}

/** The 5-minute timer. Errors also show up in Apps Script's run log and failure emails. */
function revosAutoSync() {
  try {
    sync_(false);
  } catch (e) {
    track_("error", errorCode_(e));
    throw e;
  }
}

function revosTurnOn() {
  try {
    if (!props_().getProperty(P_KEY)) throw new Error("Connect the sheet first: RevOS > Connect...");
    removeTriggers_(["revosAutoSync"]);
    ScriptApp.newTrigger("revosAutoSync").timeBased().everyMinutes(5).create();
    installEditTrigger_();
    track_("turn_on");
    toast_("Automatic sync is on: every 5 minutes. Syncing now...");
    revosSyncNow();
    return true;
  } catch (e) {
    alert_(e.message);
    return false;
  }
}

/** Stops the timer. Edits are still marked, so Sync now sends them. */
function revosTurnOff() {
  removeTriggers_(["revosAutoSync"]);
  track_("turn_off");
  toast_("Automatic sync is off. Use RevOS > Sync now to sync by hand.");
}

function revosDisconnect() {
  var ui = SpreadsheetApp.getUi();
  if (ui.alert("Disconnect from RevOS?", "The sheet stops syncing. Your rows and columns stay as they are.", ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  removeTriggers_(["revosAutoSync", "revosOnEdit"]);
  track_("disconnect");
  var p = props_();
  [P_KEY, P_URL, P_CURSOR, P_TAB, P_FILL].forEach(function (k) { p.deleteProperty(k); });
  toast_("Disconnected from RevOS.");
}

/** Status dropdown (the sheet's own words plus RevOS's) and colors by group. */
function revosSetUpStatus() {
  try {
    var cfg = api_("get", "config");
    var tab = ensureColumns_(findTab_()), sh = tab.sheet, col = tab.cols.status;
    var range = sh.getRange(tab.headerRow + 1, col, Math.max(sh.getMaxRows() - tab.headerRow, 1), 1);
    // The sheet's spelling wins ("Booked " stays "Booked "), so existing cells stay valid.
    var mine = {}, extra = [], list = [];
    var old = range.getCell(1, 1).getDataValidation();
    var oldValues = old && old.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST ? old.getCriteriaValues()[0] : [];
    oldValues.concat(range.getValues().map(function (r) { return r[0]; })).forEach(function (v) {
      var t = String(v == null ? "" : v);
      if (!t.trim() || t.length > 60 || mine[norm_(t)]) return;
      mine[norm_(t)] = t;
      extra.push(t);
    });
    cfg.statuses.forEach(function (s) { list.push(mine[norm_(s)] || s); });
    extra.forEach(function (t) { if (list.indexOf(t) < 0) list.push(t); });
    list = list.slice(0, 450);
    range.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(true).build());
    var kept = sh.getConditionalFormatRules().filter(function (r) { return !isStatusColorRule_(r, col); });
    var colors = [];
    list.forEach(function (v) {
      var g = group_(v);
      if (g) colors.push(SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(v).setBackground(COLORS[g]).setRanges([range]).build());
    });
    sh.setConditionalFormatRules(kept.concat(colors));
    track_("set_up_status");
    toast_("Status column ready: " + list.length + " choices.");
    return true;
  } catch (e) {
    track_("error", errorCode_(e));
    alert_(e.message);
    return false;
  }
}

// ---- Marking edits -----------------------------------------------------------

/**
 * Installable on-edit trigger: when a person edits data rows of the contacts
 * tab, write a time and what changed (S status, N notes, A appointment,
 * C call back, O other) into each row's hidden "RevOS edited" cell. The mark
 * lives in the row, so it moves with the row. The script's own writes don't
 * fire this.
 */
function revosOnEdit(e) {
  if (!e || !e.range) return;
  var t = tabInfo_(false), sh = e.range.getSheet();
  if (!t || sh.getSheetId() !== t.id) return;
  var r1 = e.range.getRow(), r2 = e.range.getLastRow(), c1 = e.range.getColumn(), c2 = e.range.getLastColumn();
  if (r1 <= t.headerRow) {
    t = tabInfo_(true); // the header changed: map the columns again
    if (!t || r2 <= t.headerRow) return;
    r1 = Math.max(r1, t.headerRow + 1);
  }
  var c = t.cols, letters = "";
  if (!c.edited) return;
  var hit = function (col) { return col && col >= c1 && col <= c2; };
  if (hit(c.status)) letters += "S";
  if (hit(c.notes)) letters += "N";
  if (hit(c.appointment)) letters += "A";
  if (hit(c.callback)) letters += "C";
  var own = [c.status, c.notes, c.appointment, c.callback, c.revosId, c.edited];
  for (var col = c1; col <= c2; col++) if (own.indexOf(col) < 0) { letters += "O"; break; }
  if (!letters) return;
  var range = sh.getRange(r1, c.edited, r2 - r1 + 1, 1), marks = range.getValues(), stamp = new Date().toISOString();
  for (var i = 0; i < marks.length; i++) marks[i][0] = stamp + " " + mergeLetters_(marks[i][0], letters);
  range.setValues(marks);
}

function markLetters_(mark) {
  var m = /\s([SNACO]+)$/.exec(String(mark || ""));
  return m ? m[1] : "";
}

function mergeLetters_(mark, add) {
  var have = markLetters_(mark) + add;
  return "SNACO".split("").filter(function (l) { return have.indexOf(l) >= 0; }).join("");
}

// ---- Sync --------------------------------------------------------------------

function sync_(manual) {
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(manual ? 10000 : 1000)) {
    if (manual) toast_("A sync is already running. Try again in a minute.");
    return null;
  }
  try {
    if (!props_().getProperty(P_KEY)) throw new Error("Connect the sheet first: RevOS > Connect...");
    var deadline = Date.now() + TIME_BUDGET_MS;
    var stats = { sent: 0, created: 0, changed: 0, pulled: 0, added: 0, early: false, via: manual ? "manual" : "auto" };
    var tab = ensureColumns_(findTab_());
    push_(tab, readData_(tab), stats, deadline);
    pull_(tab, stats, deadline);
    return stats;
  } finally {
    lock.releaseLock();
  }
}

function summary_(s) {
  var out = "Sent " + s.sent + " row" + (s.sent === 1 ? "" : "s") + " (" + s.created + " new, " + s.changed + " changed). " +
    "Got " + s.pulled + " update" + (s.pulled === 1 ? "" : "s") + " from the desk" +
    (s.added ? ", " + s.added + " new row" + (s.added === 1 ? "" : "s") + " added." : ".");
  return s.early ? out + " Not finished: the next sync continues." : out;
}

/**
 * New rows (a phone, no RevOS ID) and rows people changed, 400 at a time.
 * When this script reads more of the fill-in columns than the last full send
 * did (names, email, CRM ID, notes), every linked row goes once more, so
 * RevOS fills those blanks on leads it already has (it never overwrites).
 */
function push_(tab, data, stats, deadline) {
  var c = tab.cols, todo = [], p = props_();
  var fill = FILL_FIELDS.filter(function (k) { return c[k]; }), had = (p.getProperty(P_FILL) || "").split(",");
  var grew = fill.filter(function (k) { return had.indexOf(k) < 0; });
  var resend = grew.length > 0, newNotes = grew.indexOf("notes") >= 0;
  for (var i = 0; i < data.length; i++) {
    var v = data[i], id = cellText_(v[c.revosId - 1]).trim(), mark = cellText_(v[c.edited - 1]);
    var phones = phonesOf_(c, v);
    if (id ? !mark && !resend : !phones.length) continue;
    var l = markLetters_(mark), get = function (col) { return col ? cellText_(v[col - 1]) : null; };
    var notes = get(c.notes), first = get(c.firstName), last = get(c.lastName);
    if (!c.firstName && !c.lastName && c.fullName) { var nm = splitName_(get(c.fullName)); first = nm.first; last = nm.last; }
    todo.push({ i: i, mark: mark, key: phoneKey_(phones[0]), body: {
      row: tab.headerRow + 1 + i, leadId: id || null, phones: phones,
      firstName: first, lastName: last, email: get(c.email), externalId: get(c.externalId),
      status: get(c.status), notes: notes && notes.length > 4000 ? notes.slice(-4000) : notes,
      statusEdited: l.indexOf("S") >= 0, notesEdited: l.indexOf("N") >= 0 || (id !== "" && newNotes),
      appointmentEdited: l.indexOf("A") >= 0, callbackEdited: l.indexOf("C") >= 0,
      appointment: get(c.appointment), callback: get(c.callback), lastCalled: get(c.lastCall)
    } });
  }
  var ss = SpreadsheetApp.getActive();
  for (var s = 0; s < todo.length; s += PUSH_CHUNK) {
    if (Date.now() > deadline) { stats.early = true; return; }
    var chunk = todo.slice(s, s + PUSH_CHUNK);
    var res = api_("post", "push", { sheetName: ss.getName(), sheetUrl: ss.getUrl(), via: stats.via, rows: chunk.map(function (x) { return x.body; }) });
    stats.sent += chunk.length;
    stats.created += res.counts.created;
    stats.changed += res.counts.updated;
    writeBack_(tab, chunk, res.rows);
  }
  // Every row went: the fill-in columns are sent from now on only when they change.
  p.setProperty(P_FILL, fill.join(","));
}

/** "Jane Doe" → Jane / Doe; "Doe, Jane" → Jane / Doe; "Jane" → Jane. */
function splitName_(full) {
  var s = String(full == null ? "" : full).replace(/\s+/g, " ").trim();
  if (!s) return { first: null, last: null };
  var comma = s.indexOf(",");
  if (comma >= 0) return { first: s.slice(comma + 1).trim() || null, last: s.slice(0, comma).trim() || null };
  var parts = s.split(" ");
  return { first: parts[0] || null, last: parts.slice(1).join(" ") || null };
}

/**
 * Write each pushed row's RevOS ID and clear its edit mark. Checks the row
 * still holds the same phone and mark first: a row that moved or was edited
 * during the request is left for the next sync.
 */
function writeBack_(tab, chunk, results) {
  var c = tab.cols, sh = tab.sheet, first = tab.headerRow + 1;
  var lo = chunk[0].i, hi = chunk[chunk.length - 1].i, n = hi - lo + 1;
  var now = sh.getRange(first + lo, 1, n, tab.width).getValues();
  var ids = now.map(function (r) { return [r[c.revosId - 1]]; }), marks = now.map(function (r) { return [r[c.edited - 1]]; });
  var byRow = {};
  results.forEach(function (r) { byRow[r.row] = r; });
  var touched = [];
  chunk.forEach(function (x) {
    var r = byRow[first + x.i], k = x.i - lo;
    if (!r || phoneKey_(phonesOf_(c, now[k])[0]) !== x.key || cellText_(now[k][c.edited - 1]) !== x.mark) return;
    // A row RevOS couldn't read keeps its ID; a stale ID with no phone is cleared.
    if (r.leadId || r.error === "no_phone") ids[k][0] = r.leadId || "";
    marks[k][0] = "";
    touched.push(k);
  });
  writeRuns_(sh, first + lo, c.revosId, ids, touched);
  writeRuns_(sh, first + lo, c.edited, marks, touched);
}

/**
 * Pages of desk changes since the saved cursor. Each page reads the sheet
 * fresh, so rows people add meanwhile are kept and new rows go after them.
 */
function pull_(tab, stats, deadline) {
  var p = props_(), cursor = p.getProperty(P_CURSOR) || "";
  for (;;) {
    if (Date.now() > deadline) { stats.early = true; return; }
    var page = api_("get", "pull?limit=500&via=" + stats.via + (cursor ? "&since=" + encodeURIComponent(cursor) : ""));
    if (page.leads.length) {
      var data = readData_(tab), onSheet = data.length, before = snapshot_(tab, data).join("\n");
      var index = indexRows_(tab, data), changed = {};
      page.leads.forEach(function (lead) { applyLead_(tab, data, index, changed, lead, stats); });
      // Rows sorted, moved or deleted meanwhile? Then nothing is written and
      // the cursor stays put; the next sync starts from a fresh read.
      if (snapshot_(tab, readData_(tab).slice(0, onSheet)).join("\n") !== before) {
        throw new Error("Rows moved while syncing, so nothing was written. Sync again.");
      }
      flush_(tab, data, onSheet, changed);
      stats.pulled += page.leads.length;
    }
    if (page.next) { cursor = page.next; p.setProperty(P_CURSOR, cursor); }
    if (!page.more) return;
  }
}

function applyLead_(tab, data, index, changed, lead, stats) {
  var c = tab.cols, rows = index.id[lead.leadId];
  if (!rows) {
    rows = (index.phone[lead.phone] || []).filter(function (i) { return !cellText_(data[i][c.revosId - 1]).trim(); });
    if (!rows.length) {
      var row = [];
      for (var k = 0; k < tab.width; k++) row.push("");
      var pc = c.mobile || c.home || c.work;
      row[pc - 1] = lead.phone.slice(0, 3) + "-" + lead.phone.slice(3, 6) + "-" + lead.phone.slice(6);
      data.push(row);
      rows = [data.length - 1];
      stats.added++;
    }
    index.id[lead.leadId] = rows;
  }
  rows.forEach(function (i) {
    var set = function (col, value) {
      if (!col || value == null) return;
      if (sameCell_(data[i][col - 1], value)) return;
      data[i][col - 1] = value;
      (changed[col] = changed[col] || {})[i] = true;
    };
    var fill = function (col, value) { if (col && value && !cellText_(data[i][col - 1]).trim()) set(col, value); };
    var max = function (col, n) { if (col && n > (Number(data[i][col - 1]) || 0)) set(col, n); };
    set(c.revosId, lead.leadId);
    set(c.status, lead.status);
    if (lead.caller) set(c.caller, lead.caller);
    if (lead.lastCalled) set(c.lastCall, lead.lastCalled);
    // Counts never go down (the sheet may hold calls from before RevOS).
    max(c.calls, lead.calls);
    max(c.answered, lead.answered);
    max(c.booked, lead.booked);
    set(c.appointment, lead.appointment || "");
    set(c.callback, lead.callback || "");
    fill(c.firstName, lead.firstName);
    fill(c.lastName, lead.lastName);
    if (!c.firstName && !c.lastName) fill(c.fullName, [lead.firstName, lead.lastName].filter(Boolean).join(" "));
    fill(c.email, lead.email);
    if (c.notes && lead.newNotes.length) {
      var cur = cellText_(data[i][c.notes - 1]), add = [];
      lead.newNotes.forEach(function (n) {
        var line = n.day + (n.by ? " " + n.by : "") + ": " + String(n.text).replace(/\s+/g, " ").trim();
        if (cur.indexOf(line) < 0 && add.indexOf(line) < 0) add.push(line);
      });
      if (add.length) set(c.notes, (cur.replace(/\s+$/, "") ? cur.replace(/\s+$/, "") + "\n" : "") + add.join("\n"));
    }
  });
}

/** Write changed cells column by column (nearby changes in one call), then add new rows at the end. */
function flush_(tab, data, onSheet, changed) {
  var sh = tab.sheet, first = tab.headerRow + 1;
  Object.keys(changed).forEach(function (key) {
    var col = Number(key), touched = Object.keys(changed[key]).map(Number).filter(function (i) { return i < onSheet; });
    writeRuns_(sh, first, col, data.map(function (r) { return [r[col - 1]]; }), touched);
  });
  if (data.length > onSheet) {
    var add = data.slice(onSheet), at = Math.max(sh.getLastRow(), tab.headerRow) + 1, need = at + add.length - 1 - sh.getMaxRows();
    if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
    sh.getRange(at, 1, add.length, tab.width).setValues(add);
  }
}

/**
 * setValues on runs of consecutive touched rows only. Untouched rows are never
 * rewritten, so someone typing in the sheet during a sync can't lose an edit.
 */
function writeRuns_(sh, firstRow, col, values, touched) {
  touched = touched.slice().sort(function (a, b) { return a - b; });
  var i = 0;
  while (i < touched.length) {
    var start = touched[i], end = start;
    while (i + 1 < touched.length && touched[i + 1] - end === 1) end = touched[++i];
    sh.getRange(firstRow + start, col, end - start + 1, 1).setValues(values.slice(start, end + 1));
    i++;
  }
}

// ---- The contacts tab ----------------------------------------------------------

/**
 * The first tab with a phone column and a Status column in its top rows (not
 * the Status / Protocol tabs). If there's none, the error says what each tab's
 * top looks like, so the sheet can be fixed (or the script) without guessing.
 */
function findTab_() {
  var sheets = SpreadsheetApp.getActive().getSheets(), seen = [];
  for (var s = 0; s < sheets.length; s++) {
    var sh = sheets[s], label = "\"" + sh.getName() + "\"", name = norm_(sh.getName());
    var width = sh.getLastColumn(), last = sh.getLastRow();
    if (name === "status" || name === "protocol") { seen.push(label + ": skipped (status words / protocol)"); continue; }
    if (!width || !last) { seen.push(label + ": empty"); continue; }
    var top = sh.getRange(1, 1, Math.min(HEADER_ROWS, last), width).getValues();
    for (var r = 0; r < top.length; r++) {
      var cols = mapColumns_(top[r]);
      if ((cols.mobile || cols.home || cols.work) && cols.status) return { sheet: sh, headerRow: r + 1, cols: namesInIdColumn_(sh, r + 1, cols), width: width };
    }
    seen.push(label + ": " + describeTop_(top));
  }
  throw new Error("RevOS couldn't find the contacts tab. It needs a header row with a phone column and a Status column, in the top " +
    HEADER_ROWS + " rows of a tab. What it found:\n\n" + (seen.length ? seen.join("\n") : "no tabs") +
    "\n\nSend this to RevOS support, or rename the headers to Mobile phone and Status.");
}

/**
 * A tab's first header-like row, for the error above. A row that looks like a
 * person's details (an @ or a long number) is never shown.
 */
function describeTop_(top) {
  for (var r = 0; r < top.length; r++) {
    var cells = top[r].map(function (v) { return cellText_(v).replace(/\s+/g, " ").trim(); }).filter(function (t) { return t; });
    if (cells.length < 2) continue;
    if (cells.some(function (t) { return t.indexOf("@") >= 0 || t.replace(/\D/g, "").length >= 7; })) {
      return "row " + (r + 1) + " looks like contact details, with no header row above it";
    }
    var shown = cells.slice(0, 14).map(function (t) { return t.length > 24 ? t.slice(0, 23) + "…" : t; });
    var cols = mapColumns_(top[r]), missing = [];
    if (!(cols.mobile || cols.home || cols.work)) missing.push("no phone column");
    if (!cols.status) missing.push("no Status column");
    return "row " + (r + 1) + " has " + shown.join(" | ") + (cells.length > 14 ? " | …" : "") + " (" + missing.join(", ") + ")";
  }
  return "no header row in the top " + top.length + " rows";
}

/** Header row → column (1-based) per field: exact names first (ALIASES), then GUESS. */
function mapColumns_(header) {
  var names = header.map(norm_), cols = {}, taken = {};
  Object.keys(ALIASES).forEach(function (field) {
    for (var a = 0; a < ALIASES[field].length; a++) {
      var at = names.indexOf(ALIASES[field][a]);
      if (at >= 0 && !taken[at + 1]) { cols[field] = at + 1; taken[at + 1] = true; return; }
    }
  });
  GUESS.forEach(function (g) {
    var field = g[0], patterns = g[1], deny = g[2], prefer = g[3];
    if (cols[field]) return;
    if (field === "mobile" && (cols.home || cols.work)) return;
    if (field === "fullName" && (cols.firstName || cols.lastName)) return;
    for (var k = 0; k < patterns.length; k++) {
      var hits = [];
      for (var i = 0; i < names.length; i++) {
        if (names[i] && !taken[i + 1] && patterns[k].test(names[i]) && !(deny && deny.test(names[i]))) hits.push(i + 1);
      }
      if (!hits.length) continue;
      var pick = hits[0];
      if (prefer) for (var h = 0; h < hits.length; h++) if (prefer.test(names[hits[h] - 1])) { pick = hits[h]; break; }
      cols[field] = pick;
      taken[pick] = true;
      return;
    }
  });
  return cols;
}

/**
 * No First / Last / Name column: an ID or client column that holds people's
 * names is read as the name column. Kalós & Muse's MASTER tab keeps names
 * under "Client ID", next to a hidden column of real IDs (Dec 16). Names: no
 * digits or @, two to five words, in most of the first 200 rows.
 */
var NAMEISH_HEADER = /name|client|patient|guest|customer|contact|lead|member|\bid\b/;
var NOT_NAME_HEADER = /e-?mail|phone|mobile|cell|date|status|disposition|\brep\b|caller|note|source|campaign|location|provider|service/;
function namesInIdColumn_(sh, headerRow, cols) {
  if (cols.firstName || cols.lastName || cols.fullName) return cols;
  var width = sh.getLastColumn(), n = Math.min(200, sh.getLastRow() - headerRow);
  if (!width || n <= 0) return cols;
  var header = sh.getRange(headerRow, 1, 1, width).getValues()[0].map(norm_);
  var vals = sh.getRange(headerRow + 1, 1, n, width).getValues(), used = {};
  Object.keys(cols).forEach(function (k) { if (k !== "externalId") used[cols[k]] = true; });
  for (var col = 1; col <= width; col++) {
    var h = header[col - 1] || "";
    if (used[col] || !(col === cols.externalId || (NAMEISH_HEADER.test(h) && !NOT_NAME_HEADER.test(h)))) continue;
    if (!looksLikeNames_(vals, col)) continue;
    cols.fullName = col;
    if (cols.externalId === col) delete cols.externalId;
    return cols;
  }
  return cols;
}

function looksLikeNames_(vals, col) {
  var seen = 0, names = 0;
  for (var i = 0; i < vals.length; i++) {
    var t = cellText_(vals[i][col - 1]).replace(/\s+/g, " ").trim();
    if (!t) continue;
    seen++;
    if (!/[\d@]/.test(t) && /[A-Za-zÀ-ɏ]/.test(t) && /\S\s+\S/.test(t) && t.split(" ").length <= 5) names++;
  }
  return seen >= 3 && names >= seen * 0.7;
}

/** For RevOS's records: the script version and where names come from ("v8_names_one"). */
function setupDetail_() {
  try {
    var c = findTab_().cols;
    return "v" + VERSION + "_names_" + (c.firstName || c.lastName ? "split" : c.fullName ? "one" : "none");
  } catch (e) {
    return "v" + VERSION;
  }
}

/** Add the missing sync columns at the end; never moves or deletes anything. */
function ensureColumns_(tab) {
  var sh = tab.sheet, c = tab.cols, add = [];
  if (!c.appointment) add.push("Appointment");
  if (!c.callback) add.push("Call back");
  if (!c.revosId) add.push(ID_HEADER);
  if (!c.edited) add.push(EDITED_HEADER);
  if (add.length) {
    var start = sh.getLastColumn() + 1, need = start + add.length - 1 - sh.getMaxColumns();
    if (need > 0) sh.insertColumnsAfter(sh.getMaxColumns(), need);
    sh.getRange(tab.headerRow, start, 1, add.length).setValues([add]);
    tab.width = sh.getLastColumn();
    tab.cols = namesInIdColumn_(sh, tab.headerRow, mapColumns_(sh.getRange(tab.headerRow, 1, 1, tab.width).getValues()[0]));
    if (!c.revosId) sh.hideColumns(tab.cols.revosId);
    if (!c.edited) sh.hideColumns(tab.cols.edited);
  }
  tab.width = Math.max(tab.width, sh.getLastColumn());
  props_().setProperty(P_TAB, JSON.stringify({ id: sh.getSheetId(), headerRow: tab.headerRow, cols: tab.cols }));
  return tab;
}

/** Where the contacts tab is (saved by each sync), or found again. */
function tabInfo_(fresh) {
  try {
    var t = fresh ? null : JSON.parse(props_().getProperty(P_TAB) || "null");
    if (t) return t;
    var f = findTab_();
    t = { id: f.sheet.getSheetId(), headerRow: f.headerRow, cols: f.cols };
    props_().setProperty(P_TAB, JSON.stringify(t));
    return t;
  } catch (e) {
    return null;
  }
}

function readData_(tab) {
  var n = tab.sheet.getLastRow() - tab.headerRow;
  return n > 0 ? tab.sheet.getRange(tab.headerRow + 1, 1, n, tab.width).getValues() : [];
}

/** RevOS ID → rows, and each phone (last 10 digits) → rows. */
function indexRows_(tab, data) {
  var c = tab.cols, index = { id: {}, phone: {} };
  data.forEach(function (v, i) {
    var id = cellText_(v[c.revosId - 1]).trim();
    if (id) (index.id[id] = index.id[id] || []).push(i);
    phonesOf_(c, v).forEach(function (p) {
      var k = phoneKey_(p);
      if (k) (index.phone[k] = index.phone[k] || []).push(i);
    });
  });
  return index;
}

/** Each row's RevOS ID and phones: what must not move while a pull writes. */
function snapshot_(tab, rows) {
  return rows.map(function (v) { return cellText_(v[tab.cols.revosId - 1]) + "|" + phonesOf_(tab.cols, v).join(","); });
}

// ---- Cells -------------------------------------------------------------------

/** Phone cells in column order (mobile first), as text. Numbers keep every digit. */
function phonesOf_(c, v) {
  var out = [];
  [c.mobile, c.home, c.work].forEach(function (col) {
    if (!col) return;
    var x = v[col - 1];
    var t = typeof x === "number" ? String(Math.round(x)) : cellText_(x).trim();
    if (t) out.push(t);
  });
  return out;
}

/** The last 10 digits of the first usable number in a cell, or "". */
function phoneKey_(value) {
  var parts = String(value == null ? "" : value).split(/[,;\/|]|\bor\b|\band\b/i);
  for (var i = 0; i < parts.length; i++) {
    var d = parts[i].replace(/\s*(x|ext\.?|extension)\s*\d+\s*$/i, "").replace(/\D/g, "");
    if (d.length > 10) d = d.slice(-10);
    if (d.length === 10) return d;
  }
  return "";
}

var tz_ = null;
/** A cell as text; dates as "yyyy-MM-dd" or "yyyy-MM-dd HH:mm" in the sheet's time zone. */
function cellText_(v) {
  if (v == null) return "";
  if (v instanceof Date) {
    tz_ = tz_ || SpreadsheetApp.getActive().getSpreadsheetTimeZone();
    var s = Utilities.formatDate(v, tz_, "yyyy-MM-dd HH:mm");
    return s.slice(11) === "00:00" ? s.slice(0, 10) : s;
  }
  return String(v);
}

function sameCell_(cell, value) {
  var a = cellText_(cell).replace(/ 00:00$/, ""), b = String(value).replace(/ 00:00$/, "");
  return a === b;
}

function norm_(h) {
  return String(h == null ? "" : h).toLowerCase().replace(/\s+/g, " ").replace(/[:?*]+$/, "").trim();
}

/** Status words → color group, roughly as RevOS reads them. */
function group_(v) {
  var s = norm_(v);
  if (/cancel|resched|no.?show|front desk/.test(s)) return "cancelled";
  if (/do not call|dnc|remove|not qual|location|not offer|wrong|busy|spam/.test(s)) return "out";
  if (/unable|lost|not interest|call kill|hung/.test(s)) return "lost";
  if (/not a good time|call ?back|nurtur|follow/.test(s)) return "callback";
  if (/attempt|no answer|voicemail|^vm$|^na$/.test(s)) return "trying";
  if (/book|set|show|sched|automation/.test(s)) return "booked";
  return null;
}

/** A color rule this script added earlier: "text is exactly" on the Status column only. */
function isStatusColorRule_(rule, col) {
  var b = rule.getBooleanCondition();
  if (!b || b.getCriteriaType() !== SpreadsheetApp.BooleanCriteria.TEXT_EQ) return false;
  return rule.getRanges().every(function (r) { return r.getColumn() === col && r.getNumColumns() === 1; });
}

// ---- RevOS and Apps Script ---------------------------------------------------

function api_(method, path, body) {
  var p = props_(), key = p.getProperty(P_KEY);
  if (!key) throw new Error("Connect the sheet first: RevOS > Connect...");
  var opts = { method: method, headers: { Authorization: "Bearer " + key }, muteHttpExceptions: true };
  if (body) { opts.contentType = "application/json"; opts.payload = JSON.stringify(body); }
  var res = UrlFetchApp.fetch((p.getProperty(P_URL) || REVOS_URL) + "/api/sheet-sync/v1/" + path, opts);
  var code = res.getResponseCode(), json = {};
  try { json = JSON.parse(res.getContentText()); } catch (e) { json = {}; }
  if (code < 200 || code >= 300) {
    var err = new Error("RevOS: " + (json.error || "the request failed (" + code + ")."));
    err.code = "http_" + code;
    throw err;
  }
  return json;
}

/** Tells RevOS which menu item was used, or what failed. Never gets in the way. */
function track_(action, detail) {
  try { api_("post", "event", detail ? { action: action, detail: detail } : { action: action }); } catch (e) { /* ignore */ }
}

function errorCode_(e) {
  var m = String(e && e.message);
  if (e && e.code) return e.code;
  return /Rows moved/.test(m) ? "rows_moved" : /contacts tab/.test(m) ? "no_tab" : /Connect the sheet/.test(m) ? "not_connected" : "script";
}

function installEditTrigger_() {
  removeTriggers_(["revosOnEdit"]);
  ScriptApp.newTrigger("revosOnEdit").forSpreadsheet(SpreadsheetApp.getActive()).onEdit().create();
}

function removeTriggers_(names) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (names.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
}

function props_() {
  return PropertiesService.getDocumentProperties();
}

function toast_(msg) {
  SpreadsheetApp.getActive().toast(msg, "RevOS", 8);
}

function alert_(msg) {
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { toast_(msg); }
}
`;
