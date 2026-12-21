# Daily flash report (implementors)

Implementors are the sales staff who run consults at the clinics (the
`Implementor` record is also what their $140 commission hangs on). After each
clinic day they used to fill in the paper "RevOS Implementor Daily Flash
Report", photograph it into Slack #daily-flash-consults, and type the same
numbers into two Google Forms ("Daily Flash" and "Program Rev"). `/flash`
replaces all three: one page, sized for an iPad either way up and usable on a
phone.

Code: `src/lib/flash/` (logic), `src/app/flash/` (the page),
`src/app/api/flash/` (routes), `src/app/admin/flash-reports/` and
`src/app/api/admin/flash-reports/` (the admin view and CSV).

## Who can use it

| Role | Access |
| --- | --- |
| `IMPLEMENTOR` | `/flash` for the clinics listed in `FlashAccess`, and nothing else. Created in Admin → Users with role "Implementor", a clinic list and an Implementor record (left blank, the implementor with the user's name is used, created if new). Signs in straight to `/flash`. No `clinicId`, so `/clinic`, `/admin` and `/call-center` send them back. Checked live: a deactivated implementor is out at once. |
| `SUPER_ADMIN` | `/flash` for every active clinic (their own report), and the admin view. |
| `BILLING_DEPT` | The admin view and the CSV. |
| Everyone else | Neither. |

Guards: `src/lib/flash/access.ts` (pages redirect; routes return 401 / 403, and
404 for a clinic the implementor isn't on). `src/lib/flash/routes.test.ts`
pins this. There is no middleware in RevOS; confinement is the layouts' and
routes' guards, as for `CALL_AGENT`.

## The page (`/flash`)

The paper form, top to bottom:

- **Name, Clinic, Date.** The name is the user's Implementor record. Clinic:
  `?clinic=` (default: the clinic they last filed for). Date: `?day=`
  (default today in the clinic's time zone, from `CallRules.timezone` or the
  clinic's state). Implementors can open the last 31 days; super admins any
  past day; nobody a future day.
- **One card per consult**: first name, last initial, time, and the result
  (**Sold**, **Not sold**, **NQ**, **Push**). A Sold consult also takes the
  down payment ($), its date (default the report's day), how it was paid
  (RevOS, Care Credit, Cherry, Cash, PatientNow, Other + what) and **Signed RPA
  filed**. It shows when RMR starts.
- **Totals**: consults, sold, not sold, NQ, push and the close ratio, live.
  Consults counts every consult with a result, as on the paper; a consult with
  no result yet isn't counted (submit asks first). Close ratio = sold ÷
  consults: green at 75%+, amber between, red at 50% or less ("The goal is
  75%+. 50% or less is a problem.").
- **The footnotes**: RMR is always $250 a month, on a card in RevOS, and starts
  30 days after the down payment.
- **Notes**: takeaways, action items, flags for managers, clinics and
  accounting. Encrypted; never sent to Slack.
- **Submit report**, in a bar stuck to the bottom of the screen. Submitting
  signs the report as the user. They can correct and submit again the same
  (clinic) day ("Submitted at 6:42 PM"); from the next day it's locked.

Everything autosaves about a second after each change (one save in flight at a
time; failures retry and the page warns before leaving with unsaved changes).

### Pre-filled from RevOS (read-only)

- **Rows**: the clinic's call-center leads with stage `booked` or `showed`
  whose appointment falls on the report's clinic-local day, as first name +
  last initial and time. A saved report keeps its own rows; other bookings
  for that day show under **Also booked for this day** with an Add button
  (a removed booked row goes back there). **+ Add a consult** is for walk-ins.
- **Patient**: the lead's `customerId`, else the one patient in the clinic
  with the same phone (last 10 digits, as InBody pairing).
- **Payment**: if that patient has successful charges that day (`paid` or
  `pending`, not a `Subscription renewal`, net of refunds), the down payment is
  filled in with the base price (`reverseFee`: the card fee is RevOS revenue,
  not part of what was sold) and method RevOS, unless an amount is already
  entered. The card shows "Paid $X in RevOS this day".

## On submit (`submitFlashReport`, `lead-sync.ts`)

1. The report is saved and `submittedAt` stamped.
2. **The call center** sees what happened, for rows that came from a lead
   (never fails the submit; only rows whose result changed since the last
   submit are sent, tracked in `FlashConsult.leadSyncedStatus`):

   | Result | Lead | `LeadActivity` (`kind: "flash"`) |
   | --- | --- | --- |
   | Sold | `showed` (`applyStage`); links `customerId` when matched and not already linked | `flash_sold` "Consult: sold" |
   | Not sold | `showed` | `flash_not_sold` "Consult: not sold" |
   | NQ | `dnq` | `flash_nq` "Consult: not qualified" |
   | Push | `resched`, on the rebook list from the next work day, appointment cleared (`applyMark("cancelled", nextWorkDay)`) | `flash_push` "Consult: pushed to another day" |

   A do-not-call lead keeps its status (history row only). A Push on a lead
   the desk already booked again for a later day is left alone. `flash`
   activities aren't dials (`dayStats` skips them); Sold / Not sold count as
   shows on the Team report and the caller's week, once per lead
   (`SHOW_OUTCOMES` in `stages.ts`).
3. **Slack**: with `FLASH_REPORT_SLACK_WEBHOOK_URL` set, a post with the clinic,
   the implementor, the day, the totals, the close ratio, down payments by
   method, how many signed RPAs aren't filed, and a link to the report in
   RevOS. **No patient names or initials, and never the notes** (the paper
   photo had names; this stops that). `flashSlackText` builds it; tests check
   it. A correction posts again, marked "(corrected)".

## Implementors: usual clinic, calendar and their own link

One form holds both of the team's Google Forms: the Daily Flash (consults:
sold, not sold, NQ, push, notes) and Program Revenue Stats (each closed
consult's down payment, its date, the method, signed RPA filed). The methods
are the Program Revenue form's: RevOS, Care Credit, Cherry and HSA (through the
clinic), Cash and Split (add a note), plus PatientNow and Other.

**Where they are each day** (`src/lib/implementors/assignments.ts`): an
implementor's **usual clinic** on their **work days** (Admin → Implementors),
unless the team schedule says otherwise. Their calendar (Admin → Implementors →
their name) moves them for a day or a range: to another clinic (with hours), off,
or back to their usual clinic. Those are TeamShift rows, the same the team's sheet
imports into, so it replaces what the schedule had for them on those days. Their
logins can file for every clinic they're assigned to in the week either side of
today (on top of their FlashAccess rows).

**Their link** (`src/lib/implementors/flash-link.ts`, `/f/<token>`): made and
copied in Admin → Implementors ("Make link", "New link" retires the old one,
"Turn off"). No login: it opens today's form for the clinic they're assigned
to, pre-filled with that clinic's bookings for the day and the sales RevOS
took, the same as `/flash`. It fills in today, and yesterday until submitted,
for any clinic they're assigned to that week. Reports are filed as their own
login; one without a login gets a sign-in-less one (`flash-link+<id>@revosportal.invalid`)
an admin can later give an email and password. 32 random bytes; only the
sha256 is looked up, and the token is kept encrypted so admins can copy it
again. Rate limited per address and link. `noindex`.

**Their dashboard** (`/flash`, signed in): opens on today's assigned clinic,
with their next two weeks on top, then the form.

## Admin view (`/admin/flash-reports`)

Super admins and billing ("Flash reports" in the admin nav). Filter by date
range (default this month, Central), clinic and implementor.

- **Reports**: each report's totals and close ratio, Submitted or Draft; open
  one read-only (`/admin/flash-reports/[id]`, names as first name + last
  initial, notes decrypted).
- **By implementor / by clinic, per month**: reports, consults, sold, close
  ratio, down payments by method.
- **Outside payments**: Sold consults paid some other way than RevOS (amount,
  method, clinic, day): money the clinic collected itself, which RevOS bills
  the clinic for. Only a list: the billing formula isn't decided.
- **Export CSV** (`GET /api/admin/flash-reports/export`, same filters): one row
  per consult with first name + last initial, as the paper had.

Summaries, outside payments and the CSV count **submitted** reports only;
drafts are listed (and counted in the "drafts not counted" note).

## Telemetry (AuditLog)

Implementors: `ui.flash_link.view` (`valid`, the day, the clinic, `assignedHere`,
`assignment`, rows), events from the link under `actorRole` IMPLEMENTOR_LINK
with `via: "link"`, saves and submits as usual with that role;
`ui.admin_implementors.view`, `ui.admin_implementor.view`, `.link_create`,
`.link_copy`, `.link_revoke`, `.set_usual_clinic`, `ui.admin_implementor.days_set`,
`.work_days`, `.month`, `.error`; server rows `implementor.flash_link.create` /
`.revoke`, `implementor.days.set`, `implementor.update`. `/flash`'s view adds
`assignedToday` and `assignment`.

| Action | When | Metadata (never names or notes) |
| --- | --- | --- |
| `ui.flash.view` | Each `/flash` page view (server; prefetches skipped) | day, isToday, saved/submitted/locked, row counts, how many came from the call center or paid in RevOS |
| `ui.flash.add_consult`, `ui.flash.remove_consult`, `ui.flash.set_status`, `ui.flash.set_method`, `ui.flash.rpa_toggle` | Taps (`POST /api/flash/events`) | the choice, whether the row came from the call center |
| `ui.flash.error` | Save / submit failures, a blocked submit, no connection (once per kind per page load) | reason, HTTP status |
| `flash_report.save` | Autosave, at most once per report per 10 minutes | day, row and result counts |
| `flash_report.submit` | Every submit | counts, close ratio, down payments, resubmit, the call-center update's counts, Slack status |
| `flash_report.slack` | Each Slack attempt | sent, status (`sent` / `no_channel` / `rejected` / `failed`), HTTP status |
| `flash_report.export` | Each CSV download | filters, row count |
| `ui.admin_flash_reports.view` | The admin list (`view: "list"`) and a report (`view: "report"`) | filters / day and counts |
| `user.flash_access` | Admin → Users edits an implementor's clinics or record | clinic ids, implementor id |

## Data

`FlashAccess`, `FlashReport` (`@@unique([clinicId, day, userId])`, encrypted
`notes`, `submittedAt`), `FlashConsult` (first name + last initial, time,
result, down payment, method, RPA, `leadId`, `customerId`) and
`User.implementorId`. See [`data-model.md`](./data-model.md).
`FlashConsult.leadId` is a plain column, not a foreign key, so the `Lead`
model is untouched; leads are only deleted with their clinic, which deletes
the report too.

## Not built yet

- The billing formula for outside payments (the list is there to build on).
- Matching a walk-in to a RevOS patient (walk-ins have no phone on the form).
- Recording a care-credit payment as a `CareCredit` row from the form.
