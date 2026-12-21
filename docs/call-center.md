# Call center

The call center works each clinic's leads from `/call-center`, one clinic at a
time. It is the Dial Desk prototype (a single HTML file with its data in the
browser) rebuilt inside RevOS, with a shared database and calls placed through
Telnyx. Importing leads, the clinic connect link and the CRM connectors are in
[`call-center-import.md`](./call-center-import.md).

Code: `src/lib/call-center/` (logic), `src/app/call-center/` (pages),
`src/app/api/call-center/` (routes), `src/app/api/webhooks/telnyx/route.ts`.

## Who can use it

| Role | Access |
| --- | --- |
| `SUPER_ADMIN` | Every active clinic, plus **Phone setup** (connect Telnyx, buy numbers). |
| `CALL_AGENT` | Only the clinics listed for them in `CallCenterAccess`. Created in Admin → Users with role "Call center" and a clinic list. Signs in straight to `/call-center`. No patients, billing or clinic settings. |
| Director | A `CALL_AGENT` with **Director** ticked in Admin → Users (`User.isCallDirector`), and every super admin. Adds the **Team** page and goals, for the clinics they can work. |
| Everyone else | No access. |

Guards: `src/lib/call-center/access.ts`. Pages use `requireCallCenterPage` /
`requireCallCenterClinicPage` (404 for a clinic the agent can't work); routes use
`clinicRoute()` (`route-helpers.ts`), which validates path params first and then
returns 401 / 403 / 404. `src/lib/call-center/routes-security.test.ts` pins this.

## Screens (per clinic)

- **Today** (`desk-client.tsx`): the Dial Desk layout. Left, today's list by
  section; right, the person to call now with the outcome buttons and keyboard
  shortcuts (1–7 results, S skip, N note, C copy number, / search); top, the
  day's tally and the browser phone. Opening a lead from search or from Leads
  pins it on the card (`?open=<leadId>`).
- **Leads**: every lead with status filters, search, and an add-lead form.
- **Report**: the daily flash text (copy into Slack instead of the paper form),
  who was booked, talk time, and the week so far. Also the caller's **own
  numbers** for that day across all their clinics (against the daily goals,
  with the same notes the director sees), their month so far, and the clinic's
  month against its goal. Directors also get a by-caller table for the clinic.
- **Import**: see [`call-center-import.md`](./call-center-import.md), and the
  Google Sheet sync on the same tab ([`sheet-sync.md`](./sheet-sync.md)).
- **Call rules**: the clinic's rules (below).

## Team report and goals (`team.ts`, `team-server.ts`)

For directors, at `/call-center/team`. It opens on the **morning report**: the
last work day before today (Monday shows Friday), Central time.

- **The month against its goals**: consults booked and shows, per clinic and in
  total. Pace is the goal spread over the clinic's work days: "on pace" when
  we're at or past where the goal says we should be by the end of that day and
  the current rate ends the month at the goal; otherwise "behind", with how
  many a day the rest of the month needs. Clinics without a goal count toward
  the totals' actuals only, and a banner names them.
- **By caller**: each caller's dials, people talked to, bookings, reach rate
  (talked to ÷ people called), bookings per conversation, talk time, and their
  month (booked, and shows on leads they booked). Counts are the daily flash's,
  summed per day. Callers are everyone who dialed this month plus every active
  non-director agent on these clinics, so an agent with no dials shows up.
- **To talk about** (`coachingNotes`): under the daily dial or booking goal; a
  reach or booking rate under 75% of the team's that day (only with at least 20
  people called / 10 conversations); or no dials at all. Empty = on track.
- **Goals** (`/call-center/team/goals`): per clinic per month (`CallGoal`), and
  one daily goal per caller across all their clinics (`CallCenterSettings`).

### Morning report

`GET /api/cron/call-center-morning-report` (GitHub Actions,
`.github/workflows/call-center-morning-report.yml`, 12:00 UTC = 6 AM Central in
winter, 7 AM in summer) posts the report to Slack through the incoming webhook
in `CALL_CENTER_REPORT_SLACK_WEBHOOK_URL` (`morning-report.ts`). It sends counts
and caller names only, never patient details. It skips days with no calling,
days before the call center has any dials or goals, and days already sent
(`?force=1` sends again). Without the webhook it goes through the RevOS bot to
the call center channel set on the Team page; with neither, directors use
**Copy for Slack** on the Team page.

### Evening Slack reports (`src/lib/evening-reports.ts`)

`GET /api/cron/evening-reports` (`.github/workflows/evening-slack-reports.yml`,
23:05, 00:05 and 01:05 UTC: 6 and 7 PM Central in both CST and CDT) posts
through the RevOS bot (`SLACK_BOT_TOKEN`, as for failed-payment alerts):

- **6 PM, implementors' channel: daily flash consults.** Each clinic's flash
  report for the day (consults, sold, not sold, NQ, push, close ratio, down
  payments; "not submitted yet" for a draft), anyone on the team schedule at a
  clinic who hasn't filed, and the submitted totals. Days with no reports and
  nobody scheduled post nothing.
- **7 PM, call center channel: daily flash calls.** Today's Team report (each
  caller's dials, people reached, booked and talk time; each clinic's month
  against its goal). Work days only.

Each goes once a day from its hour (the extra runs do nothing). Counts, clinics
and staff names only, never a patient's name. The channels (`#name` or a
channel id) are set by a super admin in **Slack reports** on the Team page,
which also has **Post a test now** (a test doesn't count as the day's post).
The bot must be invited to each channel (`/invite @revos_alerts`); Slack's
refusal (`not_in_channel`) is shown on the test and recorded.

### Telemetry

All in `AuditLog`: views `ui.call_center_home.view`, `ui.call_desk.view`,
`ui.call_center_leads.view`, `ui.call_center_import.view`,
`ui.call_center_rules.view`, `ui.call_center_phone_setup.view`,
`ui.call_center_team.view`, `ui.call_center_goals.view`,
`ui.call_center_report.view` (server-side, once per page view, prefetches
skipped: `views.ts`) and `ui.clinic_connect.view` (the public connect page,
`actorRole` PUBLIC, never the token). Taps and errors through
`POST /api/call-center/events`: `ui.call_center_team.copy_report`,
`ui.call_center_report.copy_flash`, `ui.call_desk.copy_number`,
`ui.call_desk.open_from_search`, `ui.call_desk.cancel_prompt`,
`ui.call_desk.error` and `ui.call_center.error` (`detail` = where + the message
shown). Desk actions: every result and update is a `LeadActivity` row and every
call a `LeadCall` row; Skip writes `call_desk.skip` and "Add 25 new leads"
`call_desk.add_fresh`. Saves
`call_center.goals.update` / `call_center.goals.update_failed`; the director
flag `user.call_director.set`; each morning run `call_center.morning_report.send`
(`sent`, `skipped`, Slack `status`); each evening report attempt
`slack_report.implementors` / `slack_report.callcenter` (`sent`, `skipped`,
`slackError`, counts, `test`); channel saves `slack_report.channels_update`;
the Team page's `ui.call_center_team.slack_test` and `ui.call_center_team.error`,
and its view's `slackChannelsSet`. `/admin/audit` hides `ui.*` rows.

## The day's list (`queue.ts`)

A port of the Dial Desk's `buildPlan()`, recomputed from the database on every
request so several agents (and the auto dialer) share one list:

1. **Callbacks**: stage `nurture` whose call-back time is today or earlier.
2. **Confirmations**: booked leads 2 days, 1 day, or the morning of their
   appointment (each touch only once; none after the appointment).
3. **Rebooks**: stage `resched` due today.
4. **Follow-ups**: stage `cycle` due today and not already tried today, capped
   at `dailyTarget − worked − above − freshFloor`; the rest are "held" for the
   next work day.
5. **New leads**: on new-lead days, the remaining room (priority first, then
   oldest), plus any "Add 25 new leads" for the day (`CallDay`).

"Done" items come from today's `LeadActivity` rows (`kind` = the section).
"Skip for now" sends a lead to the end of the day. A lead another agent has
open is skipped for the current card (`Lead.claimedById/claimedUntil`, 3-minute
claim). A call back set for later today stays on the list with its time, but the
desk and the auto dialer only put someone on it within 5 minutes of that time
(`callbackWaiting`); if nothing else is left, the desk offers it anyway.

## What a result does (`outcomes.ts`)

A port of the Dial Desk's `logOutcome` / `finishNA`:

- **No answer** counts one try per day; after `spacingDays` work days it comes
  back (1 = the next work day, the clinics' "call daily until an answer");
  after `maxAttempts` it's lost ("Unable to contact").
- **Straight to voicemail** (double-dial on): the first one keeps the lead open
  ("dial once more right now"); the result of the second dial finishes it. Never
  leave a voicemail on these calls.
- **Booked** sets the appointment and resets confirmation calls, and records
  `bookedVia: "phone"` (the sheet's "Appointment Set via Phone"). **Call back**
  sets the time and whether they asked for it or it was "Not a good time"
  (`callbackReason`). **Not interested** → lost. **Hung up** → lost, "Phone call
  kill". **Not qualified** asks why (Location, Service not offered, Wrong
  number, Busy signal, Spam; kept in `lostReason`); it and **Remove, do not
  call** are never called again.
- Confirmation calls: **Confirmed** stops them; **No answer** on the morning of
  puts the lead on the front-desk text list; **Cancelled** → rebook from the
  next work day; after `rebookAttempts` no-answers the front desk texts them.
- "Update without a call": showed, clinic says cancelled / no-show, set status,
  priority, appointment time, put back in rotation.

Notes are encrypted (`encryptField`). Every change writes `LeadActivity`.

**From the implementors' flash report** ([`flash-report.md`](./flash-report.md)):
when an implementor submits the day's consults, booked leads are updated
without a call: Sold or Not sold → showed (Sold links the patient), NQ → not
qualified, Push → rebook from the next work day. These are `LeadActivity`
rows with `kind: "flash"` ("Consult: sold", …); they aren't dials, and Sold /
Not sold count as shows (once per lead) on the Team report and the week.

### The clinics' sheets (`status-text.ts`)

Each clinic's call team has a Google Sheet ("Client Marketing Sheet") with a
Status column, a Status tab that defines the words, and a Protocol tab. The desk
follows both:

| Sheet status | Desk |
| --- | --- |
| Attempt 1, 2, 3 | No answer, try 1–3 (`attempts`) |
| Lost - Unable to Contact | Lost after the 4th no-answer day |
| Call Back / Not a good time (both need a date and time) | Call back, with `callbackReason` |
| Not Interested / Phone Call Kill | Lost: Not interested / Hung up |
| Location, Service Not Offered, Wrong Number, Busy Signal, Spam | Not qualified, with that reason |
| Appointment Set via Phone | Booked by the desk (`bookedVia: "phone"`) |
| Booked through automation | Booked online or by a text flow (`bookedVia: "automation"`) |

Older sheets use Not Called Yet, New Lead, No Answer, Voicemail, Nurturing,
Lost, Not Qualified, Booked, Booked then cancelled; `readStatus()` reads both,
and imports keep the detail (an "Attempt 3" row starts with 3 tries used).
`statusLabel()` writes a lead back in either vocabulary (for the sheet sync).

Protocol tab → defaults: call daily until an answer, double-dial and no
voicemails, 4 attempts (4 days), 9 AM–7 PM, never Sunday.

Results that change an appointment also text the patient when they've agreed
to texts (booked, moved, cancelled, not reached on the morning of): see
[Texting](#texting).

## Call rules (`rules.ts`, `CallRules`)

Per clinic, edited on the Call rules tab by agents or super admins. Defaults are
the clinics' protocol and the Dial Desk's: 200 dials a day, 4 tries on 4 work days (daily), Mon–Fri, new leads
Tue–Fri, 9 AM–7 PM clinic time, 3 rebook tries, confirmations at 48 h / 24 h /
morning-of, at most 3 calls per person in 24 hours, double-dial on, 25-second
ring. Guard rails the page can't loosen: never Sunday, calls only between
8 AM and 9 PM clinic time, at most 10 calls per person per 24 hours. A clinic
without a row uses the defaults with the time zone guessed from its state.

## Calling (`dialer.ts`, `telnyx.ts`)

Telnyx's documented outbound-dialer pattern:

1. **Go live**: the desk asks for a session (`DialerSession`), gets a 24-hour
   JWT for the agent's browser phone (one on-demand telephony credential per
   agent, `User.telnyxCredentialId`), and the Telnyx WebRTC SDK places one call
   carrying the `X-RevOS-Session` SIP header. The agents' credential connection
   has call parking on, so Telnyx parks that call and sends `call.initiated`;
   RevOS answers it. That leg is the agent's line for the whole session. A leg
   from a different credential than the session's agent is hung up.
2. **Each call**: `POST /calls` on the Call Control application from the
   clinic's Telnyx number (`ClinicPhoneNumber`), then the lead leg is bridged
   onto the agent's line with `park_after_unbridge=self` so the agent's line
   survives the lead hanging up.
   - Manual: bridged as soon as it starts ringing (ringback, then the person).
   - Auto: bridged on answer, or with **Skip voicemails** on, when answering
     machine detection (premium) says it's a person; machines are hung up and
     logged as voicemail.
3. **Auto-dial** is progressive: one call at a time per agent, so a person who
   answers is always connected to a live agent. A no-answer is redialed once
   right away when double-dial is on, then the next lead in list order.
   Confirmation calls and call-backs whose time hasn't come are left to the
   agent. It stops (and says why) at the end of the list, outside calling hours,
   or when the desk stops polling (75-second heartbeat).
4. **Inbound**: a call to a clinic's number rings the first free agent working
   that clinic. With nobody free, the caller hears a short message and the lead
   goes to the top of Callbacks (booked / do-not-call leads keep their status).

Every dial re-checks on the server: calling hours, do-not-call, the 24-hour cap,
written consent (auto only, when "Only auto-dial leads with written consent" is
on), and the lead claim. Webhook handlers move state with conditional updates,
so retried or out-of-order events are harmless; `sessionState()` frees a call
Telnyx never reported back on.

Without phone setup the desk still works the Dial Desk way: dial from your own
phone ("Call from this computer" opens `tel:`) and log the result.

## Phone setup (super admin, `/call-center/phone-setup`)

1. Set `TELNYX_API_KEY` and `TELNYX_PUBLIC_KEY` (see
   [`operations.md`](./operations.md)). Use different keys for Dev and production.
2. **Set up Telnyx** creates a US-only outbound voice profile, the Call Control
   application and the agents' credential connection, pointed at
   `${NEXT_PUBLIC_APP_URL}/api/webhooks/telnyx`, and stores their ids in
   `CallCenterSettings`. Running it again only re-points the webhooks.
3. Give each clinic a number: search by area code or state and **Buy** (starts a
   monthly charge), or **Attach** a number already in the account. Removing a
   number in RevOS does not release it from Telnyx.

## Texting

Appointment texts, replies and offers as Premier Wellness: [`texting.md`](./texting.md).
On the desk:

- The **Booked** prompt shows the approved spoken script and "Read the script;
  they agreed to texts" (unticked). **Update without a call** has "They agreed
  to texts (read script)". A yes covers appointment texts only.
- After a result: booked → booked text; rescheduled or a new time → moved text;
  cancelled or clinic says cancelled → cancelled text; morning-of not reached →
  with consent, a "we tried to reach you" text instead of the front-desk list.
  Texting problems never fail the desk.
- A YES reply confirms the appointment (`confirmedAt`, so the confirmation
  calls stop). Other replies show in the history as "They texted"; STOP and
  START show too. These `LeadActivity` rows have `kind` `sms` and don't count in
  the day's tally.
- The facts line shows **Texts**: on (and how they agreed), off (replied STOP),
  or no consent.
- Super admins: **Texting** in the call center menu (switch, number, HELP reply,
  Telnyx connection, test text, recent texts) and **Offers**.

## Webhook (`/api/webhooks/telnyx`)

Ed25519 signature over `${telnyx-timestamp}|${raw body}` with
`TELNYX_PUBLIC_KEY`, timestamp within 5 minutes. Fails closed (503) without the
key, 401 on a bad signature. Events are handled after the 200 (`after()`).
Handled: `call.initiated`, `call.answered`, `call.bridged`,
`call.machine.premium.detection.ended` / `call.machine.detection.ended`,
`call.speak.ended`, `call.hangup`; and for texting `message.sent`,
`message.finalized`, `message.received` (`src/lib/texting/inbound.ts`).

## Data

`Lead`, `LeadActivity`, `LeadCall`, `DialerSession`, `CallRules`, `CallDay`,
`ClinicPhoneNumber`, `CallCenterAccess`, `CallCenterSettings`, `CallGoal`, and
for texting `SmsMessage`, `SmsConsent` (see [`data-model.md`](./data-model.md)).
Lead phone numbers are 10 digits and unique per clinic.

## Not built yet

- Pushing bookings to the clinic's CRM and the team Google Calendar.
- Call recording (Florida needs everyone's consent; recordings would be PHI at Telnyx).
- Undo of the last result (the Dial Desk had it).

## Testing locally

Unit tests: `queue.test.ts`, `outcomes.test.ts`, `telnyx.test.ts`,
`team.test.ts`, `routes-security.test.ts`, and for texting
`src/lib/texting/*.test.ts`. For the dialer end to end, run the built app against
a local Postgres with `TELNYX_API_BASE` pointed at a fake Telnyx server that
signs its webhooks with a throwaway Ed25519 key (set `TELNYX_PUBLIC_KEY` to its
public half). Never use a shared database.
