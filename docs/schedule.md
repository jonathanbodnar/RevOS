# Schedule, bookings, clinic notes and past records (RevOS 2.0)

This part of RevOS covers who works where each day, where the call desk's
bookings go, the clinic's own visit notes, and bringing in the sheets the team
kept. The code is in `src/lib/schedule/`, the anomaly checks in
`src/lib/anomalies/schedule.ts`, and the tables in `prisma/sql/2026-12-v2-schedule.sql`.

## Team schedule (`/call-center/schedule`)

- **Who sees it:** super admins and call-center agents. Only super admins change it. It's also in the Admin nav.
- **Week view:** laid out like the team's sheet: a row per day, a column per clinic, then who's out and the day's notes. Click a cell to add a line, or a line to change it.
- **Month view:** a calendar.
- **A line (`TeamShift`)** is a person at a clinic (on site or remote), a person out of the office, or a note. It also has optional hours as written ("9-3", "1:30pm") and a "not confirmed" flag.
- **People:** a line names a RevOS login, or an implementor without a login (`Implementor`). Anyone else is kept as written.
- **Daily Flash:** `/flash` uses the schedule two ways:
  - It opens on the clinic the implementor is scheduled at today.
  - It shows who's on the schedule at that clinic that day.

### Importing the team's sheet (`/call-center/schedule/import`, super admins)

**The sheet's layout:**
- the date in the first column
- a column per clinic (short names like "FBC", "SGMS" are matched by initials)
- "Misc" for the day's notes
- checkbox columns (Zenoti, AR, Google), which are skipped
- a column per person for days off ("Michael OOTO")

**Each column's role** is guessed from its title and cells, and can be changed.

**How cells are read:**
- Names are matched by first name, full name, or a short form that fits one person ("Amb", "Jen", "Mich").
- A name in a clinic's column only matches someone allowed there: the call center (super admins, agents), implementors at their flash-report clinics, implementors without a login, and the clinic's own staff. Anyone else is kept as a note.
- "Michael & Amber 9-2" gives both people the hours.
- "remote" makes the line remote; "?" or "(tent)" marks it not confirmed.
- A row like "STILL CONFIRMING FROM HERE DOWN" marks everything below it not confirmed.
- Text that isn't a person ("Party 5-7?", "15-min Pitch") is kept as a note at that clinic and listed in the report.

**Every import:**
- shows a preview first;
- skips lines already on the schedule, so the same sheet can be imported again;
- can be undone. Undo removes only what that import added.

## Calendar links (Google Calendar, no sign-in)

- **What it is:** a secret ICS link (`/api/calendar/<token>.ics`) that Google Calendar subscribes to (Other calendars, then +, then From URL).
- **Every link belongs to one person.** Each fetch re-checks them: deactivated, or no longer allowed at the clinic, and the link shows nothing. Billing logins can't have links.
- **Your link** (on the schedule page) has three things, only ever for clinics you can access:
  - your days;
  - the consults at the clinics you're working those days;
  - the consults you booked.
  - Providers get their days only (they see only their assigned patients in RevOS).
- **Your link to a clinic** has its booked consults and its team's days. It's on the call center's Bookings tab and the clinic's Bookings to enter page.
  - Super admins can make one for any clinic, agents for their clinics, and clinic admins for theirs. Each person makes their own; there's no shared clinic link.
- **One working link per person (and clinic):** `liveKey` is unique, so pressing "New link" twice can't leave a second, hidden link working.
- **What a consult shows:** first name and last initial, the time and the clinic. Never a phone or a note.
- **Tokens:**
  - Only a sha256 of the token is used for lookup.
  - An encrypted copy is kept so the owner can copy it again.
  - "New link" turns the old one off.
- **Limits:** 120 fetches per 10 minutes per IP and 30 per link. A fetch is logged at most once an hour (`calendar_feed.fetch`).
- **Patient data:** first name, last initial, clinic and time still identify a patient. Google Calendar should be on a Google Workspace account with a BAA before clinics use clinic links.

## Bookings to the clinic's CRM

Every consult booked on the desk (a new appointment, a moved one, or a cancel) becomes a `ConsultBooking`. The desk routes record it, and the CRM call runs after the response (`next/server` `after`), so the desk never waits.

| CRM | Takes bookings from RevOS? | What happens |
| --- | --- | --- |
| Zenoti | Yes: the guest is found by phone (or created), then create booking → slots → reserve → confirm | Sent, once a super admin picks the consult service (and optional provider) and turns sending on |
| Mindbody | Yes: the client is found by phone (or added), then `AddAppointment` | Sent, once location, consult type and provider are picked and sending is on |
| Aesthetic Record, or none connected | No | The booking goes on the clinic's **Bookings to enter** list (`/clinic/bookings`, clinic admins) |

- **Sent once.** A booking is sent automatically only for its first send. The final write is conditional (still "sending", unchanged since read), so a cancel or move during the send lands as "Cancelled: cancel it in your CRM" or "New time: change it in your CRM".
- **Refused sends** ("failed": the CRM certainly doesn't have it) keep the short reason and go on the clinic's list.
- **No clear answer** to the call that makes the appointment ("unknown"): it may be in the CRM. Never sent again; the clinic checks ("It's in our CRM").
- **Send again** (call center): only for "failed", and only after checking the CRM for an appointment at that time (found → recorded as sent).
- **After a booking reaches the CRM:** if it moves or the patient cancels, it goes back on the list. A no-show or a cancel the clinic reported never asks the clinic to cancel it.
- **Consults RevOS never recorded** (booked before RevOS kept bookings, or from the Consults Booked sheet): a desk move finds the sheet booking, or records the consult as already in the CRM with the new time for the clinic to change. Never sent.
- **The clinic's list** starts a week back; upcoming first.
- **Call center → Bookings tab:**
  - each booking with its CRM status, and **Send again**;
  - (super admins) the CRM's booking settings, with choices read from the CRM.
- **Logging:** each send is recorded on the booking (`crmStatus`, `crmError`, `crmAttempts`) and in the AuditLog as `crm.booking.sent`, `crm.booking.failed`, `crm.booking.unknown` or `crm.booking.to_enter`.
- **Not yet run live:** both Zenoti and Mindbody booking are built to the vendors' public docs. They need a clinic's real connection to verify (see "Going live" below).
- **⚠️ Verify the pre-retry checks against a live account before turning sending on.** Zenoti: `GET /v1/guests/{id}/appointments?start_date&end_date`, matched on `start_time_in_center` (or each `appointment_services` entry's), falling back to `start_time` only when no center time is given. Mindbody: `GET /appointment/staffappointments?request.clientId&request.startDate&request.endDate`, matched on `StartDateTime` and requiring `ClientId` to be this client. If either field name differs on a real account, "Send again" could miss an existing appointment.
- **Stuck sends:** a booking waiting to send, or mid-send, for over 15 minutes shows on the clinic's list as "check your CRM" and in the anomaly queue (`booking_stuck`). Cancelled while stuck, it shows as "cancel it in your CRM" (unless it was a no-show or a cancel the clinic reported).

## Two-way: bookings made in the clinic's CRM come into RevOS

`src/lib/crm/appointments-sync.ts`, switched on per clinic by a super admin on
the clinic's Bookings tab ("Bring <CRM> bookings into RevOS", with "Sync now").
Every 10 minutes (`.github/workflows/crm-appointments.yml`,
`GET /api/cron/crm-appointments`), and at once when Mindbody sends a webhook,
RevOS reads the clinic's appointments from yesterday to 30 days ahead and keeps
one `CrmAppointment` row per appointment (written only when it changed; rows
more than 2 days past are deleted). RevOS's own decisions always win over what
the CRM merely still shows:

- **Upcoming consults only.** Past appointments are recorded, never applied;
  other services are recorded, not applied (the clinic's consult service, or a
  service named "consult").
- **Once per change** (`appliedKey` = status and time), so a change made in
  RevOS that the CRM doesn't have yet is never undone.
- **Per lead, cancels first, then bookings**: a consult re-made at the same time ends booked.
- **Booked:** a lead that isn't booked is booked (`bookedVia` "clinic_crm"),
  unless RevOS cancelled or moved that very consult. A lead booked at another
  time is moved only when the clinic made that booking too, or it's the one
  RevOS sent and the clinic moved it. Do-not-call and showed leads stay.
- **Cancelled / no-show** at the booked time, once it was seen booked: rebooks,
  and RevOS's booking row is marked cancelled (nothing to cancel in the CRM).
- **Arrived / completed** at that time: showed.
- **Which lead:** the appointment's lead, else that CRM's lead with the
  person's id, else a lead with one of their phones (moves and cancels need the
  same first name). A new lead only for an upcoming booked consult of someone
  who isn't already the clinic's patient.
- Each change is a `LeadActivity` (kind `crm`); no texts, not dials. RevOS's
  reminders skip consults the clinic booked (the clinic's CRM sends its own).
- **One sync per integration at a time** (`appointmentsSyncingUntil`). A CRM
  refusing RevOS's key turns two-way off, with why, on the Bookings tab.
  Disconnecting turns it off too.

Per CRM:

| CRM | Reads appointments | Takes RevOS bookings | Notes |
| --- | --- | --- | --- |
| Zenoti | `GET /v1/appointments` a week at a time | yes | Zenoti doesn't document its status numbers, so each week is read with and without cancelled/no-shows: one only in the second was cancelled (a no-show once past). No webhook for regular appointments. |
| Mindbody | `GET /appointment/staffappointments` for the clinic's location + clients | yes | Needs the clinic's location in the booking settings (a site can hold several clinics). Webhooks `appointmentBooking.*` at `/api/webhooks/crm/mindbody`, signed (`X-Mindbody-Signature`, key in `MINDBODY_WEBHOOK_SIGNATURE_KEY`); a burst of events is one sync. Needs RevOS's Mindbody developer keys (`MINDBODY_*`). |
| Boulevard | Admin API `appointments(locationId, query)` | no (goes on "Bookings to enter") | Needs RevOS's Boulevard app (`BOULEVARD_API_KEY`, `BOULEVARD_API_SECRET`, optional `BOULEVARD_ENV=sandbox`); the clinic enters its Business ID. |
| Podium | no | no | Needs an approved Podium partner app; connecting records the request. |
| Aesthetic Record | no | no | No public API. |

None of these has run against a live account yet: the request shapes follow each
vendor's docs. Check the first live sync's counts (`crm.appointments.sync`).

## Clinic notes in RevOS

The patient's Notes tab shows clinic notes next to RevOS notes. They're read-only and marked with their source.

- **Which person:** the CRM's own id when the lead came from that CRM, else the one person there whose phone is the patient's. Never an email alone (families share them), never a search result whose phone doesn't match; two matches → nothing.
- **Zenoti:** visit notes for the guest (`GET /v1/guests/{id}/notes`).
- **Mindbody:** the client's formula notes (`GET /client/clientformulanotes`).
- **How to get them:** "Get notes from Zenoti" on the Notes tab. Anyone who can open the patient's Notes tab can use it (not the front desk, who has no Notes tab); providers only for their assigned patients.
- **Aesthetic Record:** it has no API, so its notes come from an export file on the call center's **Sheets** tab.
- **Storage:** notes are encrypted (`CrmNote.body`) and never added twice.

## Past records (call center → clinic → Sheets, super admins)

Each importer works the same way:
- The browser reads the file and sends normalized rows.
- The server checks every row again.
- The first step is a preview; importing again skips what's there; Undo removes only what that import added.
- The match report gives sheet row numbers and reasons. It never stores names, phones or notes.

| Importer | Becomes | Matching |
| --- | --- | --- |
| Consults Booked | `ConsultBooking` rows (source `sheet`) with who booked each | Lead by phone, then email. Rows with no lead are listed for review. One booking per lead per day (a unique key, so two imports at once can't double it). Rows for another clinic are skipped. |
| Daily Flash history | Past `FlashReport`s (counted as submitted; each report and its consults in one transaction; never today or a future day) and consults, so close ratios and the checks cover them | Implementor by login name (each needs an IMPLEMENTOR login). Sales are matched to patients by first name + last initial, then to a RevOS charge near the day, or a logged outside payment. A day already reported is never touched. Rows of daily totals become unnamed consults. |
| Clinic notes export | `CrmNote` rows | The row's phone decides, else its email. A name is used only when the row has neither (listed as "matched by name" to check). A phone or email that points at nobody is never overridden by a name; a phone whose patient has a different email is skipped. A key two patients share finds nobody. |

The Consults Booked and Daily Flash sheets weren't available as files (they're Google Sheets behind a sign-in). Their columns are guessed from the forms' fields, and every column can be picked by hand.

## Daily Flash Sheet on paper (`/flash/print`)

- **What it shows:** the day's consults, the same columns as the paper form, and who's on the schedule.
- **Blank rows:** six for walk-ins.
- **Codes:** each row has a code (clinic initials + date + row, plus the end of the lead id), so a photo can be matched back later.
- **Where:** "Print this sheet" on `/flash`.
- **Not built yet:** the iPad app and reading photos.

## Anomaly checks (`scheduleChecks`)

| Kind | When | Default |
| --- | --- | --- |
| `booking_not_in_crm` | A desk booking still not in the CRM | after 24 hours |
| `sold_no_plan` | A Sold consult whose patient has no subscription or installment plan (or no patient in RevOS) | after 3 days |
| `outside_payment_not_logged` | A Sold consult paid outside RevOS with no outside payment logged for the patient within 14 days | after 7 days |

They look back 60 days. All the numbers, plus how far calendar links reach (30 days back, 120 ahead), are settings on the schedule page (`ScheduleSettings`, super admins).

## Telemetry

Two-way: `crm.appointments.sync` (counts, when anything changed),
`crm.appointments.sync_failed` (the error, also on the integration),
`crm.appointments.toggle`, `crm.appointments.webhook`, and the Bookings tab's
`ui.call_center_bookings.two_way` (`on` / `off`).

**Views:**
- `ui.team_schedule.view`
- `ui.team_schedule_import.view`
- `ui.call_center_bookings.view`
- `ui.call_center_sheets.view`
- `ui.clinic_bookings.view`
- `ui.flash_print.view`
- `ui.flash.view` (now also records `onDuty` and `scheduledHere`)

**Taps and errors** (`/api/schedule/events`, see `src/lib/schedule/events.ts`):
- `ui.team_schedule.range`, `.navigate`, `.open_line`, `.cancel_line`, `.error`
- `ui.schedule_import.file_open`, `.error`
- `ui.calendar_feed.copy`, `.help_open`, `.error`
- `ui.sheet_import.file_open`, `.error`
- `ui.call_center_bookings.settings_open`, `.error`
- `ui.clinic_bookings.copy`, `.error`
- `ui.clinic_notes.error`
- `ui.flash_print.print`
- `ui.flash.print_open`

**Actions logged by routes:**
- `team_shift.create`, `.update`, `.delete`
- `sheet_import.preview`, `.apply`, `.undo`
- `calendar_feed.create`, `.revoke`, `.fetch`
- `crm.booking.sent`, `.failed`, `.to_enter`, `.moved`, `.cancelled`, `.entered`
- `crm.booking_settings`
- `crm.notes.pull`, `crm.notes.pull_failed`
- `schedule_settings.update`

## Going live

1. Run `prisma/sql/2026-12-v2-schedule.sql` on the database before deploying. It's additive and needs `2026-12-billing-anchor.sql` first.
2. Import the team's schedule sheet. For any name it lists as not matched, add a login (or implementor) and import again.
3. **Zenoti clinics:** connect on the Import tab. Then on the Bookings tab, pick the consult service, turn sending on, and book one test consult to check it lands in Zenoti.
4. **Mindbody:** needs RevOS's Mindbody developer keys, and Mindbody's OK on caching their data (see `docs/call-center-import.md`). Then the same steps as Zenoti.
5. **Aesthetic Record clinics:** use Bookings to enter. Upload a notes export on the Sheets tab.
6. Get a BAA covering Google Calendar before sharing clinic calendar links.
