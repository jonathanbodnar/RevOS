# Call center: Google Sheet sync

Each clinic's call center team keeps a Google Sheet for the clinic, the
"Client Marketing Sheet". The sheet sync keeps that sheet and the clinic's
call center in step, both ways:

- A row someone adds to the sheet becomes a lead in RevOS.
- A status or note someone changes in the sheet reaches the lead.
- What the desk does (status, caller, calls, appointments, call backs, notes)
  shows up in the sheet within 5 minutes.

It works through a Google Apps Script that the team pastes into each sheet,
and a sync key per clinic. Importing files, the clinic link and CRM
connectors are in [`call-center-import.md`](./call-center-import.md).

Code: `src/lib/call-center/sheet-sync.ts` (shapes and conversions, isomorphic),
`sheet-sync-server.ts` (keys, guard, push, pull), `sheet-sync-script.ts` (the
Apps Script), `src/app/api/sheet-sync/v1/` (the script's API),
`src/app/api/call-center/[clinicId]/sheet-sync/route.ts` (staff),
`src/components/call-center/sheet-sync-card.tsx` (the card).

## Setting it up

On the clinic's **Import** tab, under **Google Sheet sync**. Super admins and
call agents who work the clinic can use it (the same guard as the rest of the
tab).

1. Pick the status words the sheet uses (below), then **Make a sync key** and
   copy it. RevOS shows the key once.
2. Open the clinic's Google Sheet. If its name has an **.XLSX** badge, use
   **File → Save as Google Sheets** first and work in the new copy: Apps
   Script doesn't run on Excel files.
3. **Extensions → Apps Script**. In **Code.gs**, select everything and delete
   it (including Google's `function myFunction() {}`), paste the script from
   the card into the empty file, and click **Save**. A red error after saving
   means the paste was cut short.
4. In the editor's bar, **revosSetup** is picked (it's the first function).
   Click **Run**. The first time, Google asks for permission: Review
   permissions, your account, **Advanced → Go to … (unsafe) → Allow**.
5. Switch to the sheet's tab and paste the key. Setup connects, sets up the
   status column and turns on automatic sync: it syncs right away, then every
   5 minutes. It doesn't need the RevOS menu, which shows after the next
   reload (**Sync now** syncs any time and shows what it did).

If setup says the script "isn't attached to a sheet", it was pasted into a
project made at script.google.com: open Apps Script from the sheet's own
**Extensions** menu instead. The script asks only for this spreadsheet
(`@OnlyCurrentDoc`), outside requests (RevOS) and its own triggers.

The card then shows the sheet's name (a link to it), the last push and pull,
how many leads are linked to a row, and the last error.

### The RevOS menu

| Item | What it does |
| --- | --- |
| Connect… | Saves the key, checks it, finds the contacts tab, adds the sync columns, and starts marking edits. Starts the desk's changes from the beginning. |
| Sync now | One sync (below), then a short summary. |
| Turn on automatic sync | Every 5 minutes, plus the edit marker. Syncs once right away. |
| Turn off automatic sync | Stops the timer. Edits are still marked, so **Sync now** sends them. |
| Set up status column | The Status dropdown and colors. Run it again after changing the status words. |
| Disconnect | Removes the timer, the edit marker and the saved key. Rows and columns stay. |

### Status words

The two vocabularies in use (`status-text.ts`):

| Style | Sheet | Example words |
| --- | --- | --- |
| Detailed | The current template (St. Mary's) | Attempt 2, Call Back, Not a good time, Lost - Unable to Contact, Wrong Number, Appointment Set via Phone, Booked through automation |
| Simple | Older sheets (Youthful Magnolia) | Not Called Yet, No Answer, Voicemail, Nurturing, Lost, Not Qualified, Booked, Booked then cancelled |

RevOS reads both either way. The style only decides which words RevOS writes,
and the sheet's own word is kept when it already means the lead's status
(`sameStatus`): a no-answer lead the sheet calls "Voicemail" stays
"Voicemail".

**Set up status column** makes a dropdown of the sheet's own words (including
its old dropdown) plus the style's words, with "allow other values" on. The
sheet's spelling wins, so "Booked " (with the space) stays valid. Colors by
group: green booked / set / showed; yellow attempts, no answer, voicemail;
purple call back, not a good time, nurturing; gray lost; red not-qualified
reasons and do not call; orange booked then cancelled and front desk. It
replaces "text is exactly" color rules on the Status column (its own from
last time); other rules stay.

## The sheet

**The contacts tab** is the first tab whose top rows have a phone column and
a Status column. Tabs named Status or Protocol are skipped. Columns are found
by their header, any case:

| Field | Headers |
| --- | --- |
| Last name, first name | Last name, Last, Surname; First name, First |
| CRM id | ID, Client ID, CRM ID |
| Email | Email, E-mail, Email address |
| Phones, in this order | Mobile phone, Mobile, Phone, Cell, Cell phone, Phone number; Home phone; Work phone |
| Status, Caller, Notes | Status; Caller; Notes, Note |
| Date of last call | Date of last call, Last call, Last called |
| Counts (only if the sheet has them) | Calls, Answered, Booked |
| Added by the script if missing | Appointment (or Appt), Call back (or Callback), RevOS ID, RevOS edited |

The script adds missing columns at the end and hides RevOS ID and RevOS
edited. It never deletes or reorders the sheet's rows or columns. A column
like "Notes from YM" isn't "Notes", so it's left alone. Phone cells may be
numbers or text; rows are matched on the last 10 digits.

**RevOS ID** holds the lead's id once the row is linked. **RevOS edited** is
written by the edit marker (an installable on-edit trigger): when a person
edits a data row, it records the time and what changed (S status, N notes,
A appointment, C call back, O anything else). The mark lives in the row, so
it moves when rows are sorted. The script's own writes don't fire it.

## One sync

The script takes a document lock, so two syncs never overlap.

1. **Push** (`POST /api/sheet-sync/v1/push`, 400 rows a request): every row
   with a phone and no RevOS ID, and every row with an edit mark. RevOS
   answers with each row's lead id. The script writes it into RevOS ID and
   clears the mark, but only if the row still has the same phone and mark
   (a row that moved or was edited during the request waits for the next
   sync).
2. **Pull** (`GET /api/sheet-sync/v1/pull?since=…`, 500 leads a page): leads
   the desk changed since the sheet's cursor. Each page reads the sheet fresh.
   A lead is found by RevOS ID, else by phone (rows with no RevOS ID), else a
   row is added after the sheet's last row. If rows were sorted, moved or
   deleted while the page was being applied, nothing is written, the cursor
   stays, and the script says to sync again.

Apps Script stops a run at 6 minutes. The script stops at 4½ minutes and the
next sync carries on: ids written so far stay, and the cursor only moves after
a page is written. A first sync of a 4,000-row sheet is about 10 pushes and 8
pulls.

### What the pull writes

| Column | Value |
| --- | --- |
| Status | The sheet's own word when it means the lead's status, else the style's word ("" for a new lead in the detailed style). |
| Caller | Initials of whoever last worked the lead on the desk ("Jamaine Williams" → JW). Never cleared. |
| Date of last call | Clinic-local date. Never cleared. |
| Calls, Answered, Booked | Dials; 1 if anyone ever talked to them (a talk outcome); 1 if ever booked. These never go down, because the sheet may count calls from before RevOS. |
| Appointment | Clinic-local "YYYY-MM-DD HH:mm", or blank when there's none. |
| Call back | Same, only while the lead is a call back. |
| Notes | Each new desk note on its own line, `12/3 JW: text`, unless that line is already in the cell. |
| Names, email | Only into blank cells. |

### What the push does to a lead

A row is matched by its RevOS ID (only this clinic's leads, and only while
the row still has that lead's phone, so a copied row with the hidden id
isn't taken for the original), else by each phone in column order.

- **New person**: goes through the file import (`importRows`, a `LeadImport`
  with source `sheet` and via `sheet`), so the start is the same as a file
  import: stage and tries from the status words, a lost or not-qualified
  reason, how it was booked, the last call date (Date of last call), an
  appointment, current patients start as Showed. The notes cell becomes the
  lead's note. A call-back time is added for call-back leads.
- **Blanks** (first name, last name, email, CRM id) are filled. Typed values
  in RevOS are never overwritten.
- **Status** (the conflict rules):
  - "Do not call" in the sheet always moves the lead to Do not call, even on
    the first link, keeping the desk's counters. Nothing in the sheet ever
    takes a lead out of Do not call.
  - The first time a lead the desk already has is linked to a row, the desk
    wins: its status is kept and the next pull writes it into the sheet.
  - After that, a status changes only when a person changed the Status cell
    (the S mark), the text differs from what the sheet last showed
    (`Lead.sheetStatus`), and it doesn't already mean the lead's status. It's
    applied like a status from an import (tries from "Attempt 3", the reason,
    the due day) and logged as a `LeadActivity` with kind `sheet`, outcome
    `status` and the note `Sheet: <text>` (encrypted). A cleared cell never
    changes the desk.
  - Since a person's change wins over the desk only when it's newer than
    what the sheet last showed, a sheet that's behind the desk (a pull
    hasn't run yet) can't undo the desk's work when someone edits another
    cell.
- **Notes**: when the Notes cell was edited, its new lines are added as a
  `LeadActivity` (kind `sheet`, outcome `note`, encrypted). Lines the lead
  already has (earlier sheet notes, desk notes in either form) are skipped.
  The desk's own running note (`Lead.lastNote`) is left alone.
- **Appointment / Call back**: an edited cell sets the appointment (booked
  leads only; confirmation calls start over) or the call-back time (call-back
  leads only). On the first link they only fill a blank. Logged as kind
  `sheet`, outcome `appt` / `callback`.
- `Lead.sheetStatus` becomes the row's status text and `Lead.sheetSyncedAt`
  the time.

Sheet entries show in the desk's history as "Changed in the sheet", "Note in
the sheet", and so on. They never count as dials or calls in the daily flash
or the Team report.

### Why a pull doesn't cause the next pull

The pull returns leads by `Lead.updatedAt`. After building a page it writes
each lead's `sheetStatus` and `sheetSyncedAt` with one SQL statement that
doesn't set `updatedAt` (Prisma only sets `@updatedAt` in its own update
calls). Leaving the column alone, rather than writing back the value it read,
also means a desk change that lands in between still shows in the next pull.

Every desk result, update and import changes the lead row, so `updatedAt`
catches them. The one activity without a lead change is a missed inbound
call on a booked / showed / do-not-call lead, which changes nothing the sheet
shows. Changes from the last 5 seconds wait for the next pull, so a write that
commits a moment after its timestamp can't slip behind the cursor. Notes are
sent again from 2 minutes before the cursor; the script skips lines it
already has.

## API

Auth: `Authorization: Bearer <key>`. Responses are `no-store`.

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/sheet-sync/v1/config` | | `{ clinicName, style, statuses, timezone }` |
| POST | `/api/sheet-sync/v1/push` | `{ sheetName?, sheetUrl?, style?, rows: [{ row, leadId?, phones[], firstName?, lastName?, email?, externalId?, status?, notes?, statusEdited?, notesEdited?, appointmentEdited?, callbackEdited?, appointment?, callback?, lastCalled? }] }` (≤ 500 rows) | `{ rows: [{ row, leadId, created, error? }], counts }` |
| GET | `/api/sheet-sync/v1/pull` | `?since=<cursor>&limit=<1–1000, default 500>&via=manual\|auto` | `{ leads: [{ leadId, phone, firstName, lastName, email, status, stage, caller, lastCalled, calls, answered, booked, appointment, callback, newNotes: [{ day, by, text }] }], next, more }` |
| POST | `/api/sheet-sync/v1/event` | `{ action: connect \| turn_on \| turn_off \| set_up_status \| disconnect \| error, detail? }` (`detail` a short code like `http_401`) | `{ ok: true }` |

- Rows are checked one at a time: a bad row comes back with `error:
  "invalid"`, a row with no usable phone (and no lead) with `"no_phone"`,
  and the rest still sync. The `*Edited` flags default to true when missing.
- `sheetUrl` is kept only when it's a `https://docs.google.com/spreadsheets/`
  address. `style` sets the clinic's status words (the script doesn't send
  it; the card does). `via` (push body, pull query) says whether a person
  started the sync or the timer did; it's only recorded.
- The cursor is opaque (the last lead's `updatedAt` and id). An unreadable
  cursor starts from the beginning. `next` is null until something was pulled.
- Errors: 401 for a missing, made-up or turned-off key (one message for
  all), 429 over a rate limit, 413 / 400 for a body that's too big or
  unreadable, 500 if saving fails. Failures are saved on the card as
  `lastError` in plain words.

Staff (`clinicRoute`: 401 / 403 / 404):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/call-center/[clinicId]/sheet-sync` | The sync's status (never the key). |
| POST | `/api/call-center/[clinicId]/sheet-sync` | Make a key, `{ style? }`. The key is in this response only. |
| PATCH | `/api/call-center/[clinicId]/sheet-sync` | `{ style }`. |
| DELETE | `/api/call-center/[clinicId]/sheet-sync` | Turn the key off. |

## The key

- `rvs_` plus 32 random bytes in base64url (47 characters). RevOS stores its
  sha256 (`tokenHash`) and the last 4 characters (`tokenHint`), never the key.
- One per clinic (`ClinicSheetSync`, unique on `clinicId`). **Make a new key**
  replaces the old one on the same row, so the old key stops working at once.
  **Turn key off** sets `revokedAt`. Either way the sheet's next sync gets a
  401 and the script shows the message.
- The script keeps the key in the spreadsheet's document properties. Anyone
  who can edit the sheet and opens Apps Script can see it. The card says so.
  If it gets out, make a new key.
- A key for an inactive clinic doesn't work.

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| Requests per key | 120 per 10 minutes (a full first sync is about 20) | `SHEET_KEY_LIMIT`, in memory per instance |
| Requests per address | 1,200 per 10 minutes, before the key lookup (Apps Script shares Google's addresses) | `SHEET_IP_LIMIT` |
| Rows per push | 500 (the script sends 400) | `PUSH_MAX_ROWS` |
| Request body | 3 MB | `readJsonBody` |
| Notes cell | the last 4,000 characters; a note added to history at most 2,000 | script / server |
| Leads per pull | 1,000 (the script asks for 500) | `PULL_MAX_LIMIT` |
| Desk notes per lead per pull | the newest 20 | `MAX_PULL_NOTES` |
| One run of the script | stops at 4½ minutes and continues next time | script |

## Telemetry and audit

All in `AuditLog`, ids and counts only, never names, phones or notes
(`sheet-sync-server.test.ts` checks):

- Views: `ui.sheet_sync.view` (`state`, `style`, `hasError`,
  `scriptVersion`) and `ui.call_center_import.view`, once per Import tab
  view (`logCallCenterView`, prefetches skipped).
- Taps (`POST /api/call-center/events`, with a short `detail` code):
  `ui.sheet_sync.copy_script`, `ui.sheet_sync.copy_key`,
  `ui.sheet_sync.style_change`, `ui.sheet_sync.error` (`create_500`,
  `revoke_network`, …).
- Staff actions: `sheet_sync.key_created` (`replaced`, `style`, `hint`),
  `sheet_sync.key_revoked`, `sheet_sync.style_set`.
- The sheet's RevOS menu (`POST /api/sheet-sync/v1/event`):
  `ui.sheet_sync.script_connect`, `script_turn_on`, `script_turn_off`,
  `script_set_up_status`, `script_disconnect`, and `script_error` with a code
  (`http_401`, `rows_moved`, `no_tab`, `not_connected`, `script`). Sync now
  and the timer show up as `sheet_sync.push` / `sheet_sync.pull` with `via`
  `manual` or `auto`.
- Every script call, with `actorRole` `SHEET_SYNC`: `sheet_sync.config`,
  `sheet_sync.push` (received, created, linked, updated, statusChanges,
  notes, dnc, invalid, noPhone, importId, via), `sheet_sync.pull` (leads,
  notes, more, fromStart, via), and failures `sheet_sync.push_rejected`,
  `sheet_sync.push_failed`, `sheet_sync.pull_failed`. A turned-off or
  rate-limited key is logged as `sheet_sync.denied` at most once an hour.

## Privacy

The sync copies patient names, phone numbers, emails, appointment times and
call notes into Google Sheets. That makes Google a business associate for
this data: it needs a signed Google Workspace BAA, and the sheets must live
in that Workspace. This is an open question in
[`hipaa.md`](./hipaa.md#7-business-associate-agreements-your-action).

## Not built

- A per-sheet history of what each sync changed (only counts are kept).
- Telling the sheet that its script is out of date. The card sends
  `scriptVersion` with its view; a later script could report its own.
- Changing a row's phone makes it a different lead (leads are one per phone);
  the old lead stays in RevOS.

## Testing

`sheet-sync-server.test.ts` (keys, guard, rate limit, push rules, pull
paging and wording, the `updatedAt` rule, routes, audit) and
`sheet-sync-script.test.ts`, which runs the Apps Script in node against a fake
spreadsheet and a fake RevOS.
