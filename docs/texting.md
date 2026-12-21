# Texting

RevOS texts patients as **Premier Wellness**, from one number, through one
Mixed A2P 10DLC campaign on Telnyx (appointment notices + marketing). Texting is
**off** until a super admin turns it on (Call center → Texting). While it's off,
every text RevOS would have sent is still recorded, as skipped.

Code: `src/lib/texting/` (logic), `src/app/call-center/texting/` (pages),
`src/app/api/call-center/admin/texting/` (settings routes),
`src/app/api/cron/sms-reminders/` (cron), `src/app/api/webhooks/telnyx/route.ts`
(delivery reports and replies). Consent pages and the opt-in wording:
[`text-reminders.md`](./text-reminders.md).

| File | What it does |
| --- | --- |
| `messages.ts` | The wording of every text, reply keywords, the content checks, the desk's "Texts" label. Isomorphic. |
| `schedule.ts` | Consent rules, quiet hours, the Florida/Oklahoma cap, the offers month, when reminders are due. Pure. |
| `send.ts` | The queue: `queueText`, `attemptSend`, `processQueue`, settings. |
| `consent.ts` | `SmsConsent` updates: web form, spoken yes on a call, STOP, START. |
| `appointments.ts` | Desk hooks (booked, moved, cancelled, not reached) and the reminders cron. |
| `inbound.ts` | Telnyx `message.*` webhooks: delivery status and replies. |
| `admin.ts` | Settings, connecting the number in Telnyx, the test text, offers. |

## Kinds of text

| Kind | Purpose | When |
| --- | --- | --- |
| `optin_confirm` | optin | Someone opts in on the web form or says yes on a call. |
| `appt_booked` | appointments | The desk logs **Booked**. |
| `appt_d2` / `appt_d1` / `appt_d0` | appointments | Reminders: 2 days before and the day before (from 10 AM), and the same day (from 8 AM, with an hour or more to go). Clinic time. |
| `appt_missed` | appointments | The morning-of confirmation call wasn't answered (`cna` on `d0`). |
| `appt_moved` | appointments | **Rescheduled**, or the appointment time edited. |
| `appt_cancelled` | appointments | **Cancelled** on a confirmation call, or **Clinic says cancelled**. |
| `confirm_reply` | reply | They texted YES and it confirmed an appointment. |
| `status_callback` | appointments | The desk logs **Call back** (says when we'll call), if switched on. |
| `status_noanswer` | marketing | **No answer** or **Voicemail**, if switched on; at most once a week a person. |
| `status_notinterested` | marketing | **Not interested**, if switched on; at most once a month a person. |
| `help` / `stop` / `start` | reply | They texted HELP, STOP or START. |
| `offer` | marketing | A super admin queued an offer. |
| `test` | test | The test text on the Texting page. |
| `inbound` | (in) | Anything they text us. |

Wording rules (`messages.ts`, checked for every kind by `messages.test.ts`):
starts with `Premier Wellness:`, automated texts end with `Reply STOP to opt
out.` (the opt-in and opt-out confirmations use their approved wording), 320
characters or fewer, plain characters only (one encoding), no links (the HELP
reply may name the opt-in page), no treatment or drug names, never "reply
CANCEL". Times are in the clinic's time zone (`CallRules.timezone`); the
call-back number is the clinic's call-center number, else its own phone.

The appointment and status texts' wording is one set of templates for every
clinic (`desk-texts.ts`), editable on the Texting page with `{{firstName}}`,
`{{clinic}}`, `{{day}}`, `{{date}}`, `{{time}}`, `{{address}}` and
`{{clinicPhone}}`. The defaults are the approved wording. A sentence with
`{{address}}` is left out when the clinic has none (or the text runs long);
`{{clinicPhone}}` falls back to Premier Wellness's number. A saved wording must
pass the same rules, keep its date and time, and a reminder must keep "Reply
YES".

Clinic names go into appointment texts as they are. If a clinic's name names a
treatment, it would appear in every text to its patients; that clinic needs a
texting name first (not built).

## Before every send (`send.ts`)

Each text is a `SmsMessage` row first (body encrypted), then an attempt. In order:

1. Texting is on, else skipped `texting_off`.
2. A from-number is set, else skipped `no_from_number`.
3. Appointment texts: the appointment hasn't passed (`appointment_passed`) and
   the lead is still booked for that exact time (`appointment_changed`).
4. Consent (`schedule.ts` `consentBlock`):
   - appointment texts: `SmsConsent.appointments` and not opted out;
   - offers: `marketing`, not opted out, and offers switched on;
   - replies, opt-in confirmations and tests: not opted out. The STOP
     confirmation and HELP replies always go (carriers expect HELP to be
     answered whatever the opt-in state).
5. Reminders that couldn't go out on the day they were queued are skipped
   (`too_late`): "tomorrow" would be wrong.
6. Quiet hours: appointment texts 8 AM to 8 PM clinic time; offers only when
   it's 8 AM to 8 PM in every continental zone (11 AM to 8 PM Eastern), and for
   808 / 907 numbers in Hawaii / Alaska too. Replies and opt-in confirmations go
   any time. Held texts stay `queued` with `sendAfter` = when the window opens.
7. Offers: at most 4 per person per calendar month (Eastern), else skipped
   `monthly_cap` (the web form promises "Up to 4 msgs/month").
8. Florida and Oklahoma area codes: at most 3 automated texts (appointments,
   offers, opt-in confirmations) in any 24 hours; keyword replies don't count.
   Held until the oldest of the three is a day old.

Then `POST /v2/messages` (`telnyx.ts` `sendMessage`): `sent` with the Telnyx
message id, or `failed` with Telnyx's error and code. Each attempt that reaches a
decision writes an `AuditLog` row (`sms.sent`, `sms.failed`, `sms.skipped`:
target the phone, metadata kind / purpose / message id / reason, never the
body). Texts tied to a lead (other than keyword answers) add a "Text sent" line
to its desk history (`LeadActivity` kind `sms`, outcome `sms_out`).

A row being sent is leased for two minutes (`sendAfter`), so the cron and an
immediate send never both send it. Each queue run sends at most 200 (oldest
first), so a large offer goes out over several 15-minute runs. A Telnyx error
fails the text for good (no automatic retry); queue it again by hand if needed.

## Consent (`consent.ts`)

`SmsConsent` (one row per phone) is the state the queue checks; the AuditLog
`sms_consent.*` rows stay the permanent record (never purged).

| Event | `SmsConsent` | AuditLog |
| --- | --- | --- |
| Web form (`/text-reminders`) | Exactly the boxes ticked (both unticked = both false). A yes clears an old STOP. | `sms_consent.opt_in` / `.declined` (written by the route first). |
| Spoken yes on a call | `appointments` true, STOP cleared, `source` `desk:verbal`. Offers stay on only if they were on and not stopped. Sends the confirmation that asks for YES (`optin_ask`). | `sms_consent.opt_in`: `source:"desk:verbal"`, staff, clinic, lead, the script and its version, the confirmation text. Written first; if it fails, nothing changes. |
| YES to that confirmation | `marketing` true, `source` `sms:YES`, only when `optin_ask` is the newest text asking for a YES (last 7 days) and they haven't replied STOP. Sends the offers confirmation (`marketing_confirm`). | `sms_consent.opt_in`: `source:"sms:YES"`, `doubleOptIn`, the ask and reply message ids. |
| STOP (and the other opt-out words) | `optedOutAt` set; flags kept. | `sms_consent.opt_out` (`source:"sms:STOP"`). |
| START / UNSTOP | `optedOutAt` cleared; a new number (or one with no yes) gets appointment texts. | `sms_consent.opt_in` (`source:"sms:START"`). |

`marketing` is set true only by the web form's offers box or by a YES to the
confirmation after a spoken yes (Telnyx's double opt-in). A YES answers the
newest text that asked for one: the offers question or an appointment
reminder (`YES_ASK_KINDS`).

Each opt-in that turns texts on sends `optin_confirm`. People who opted in on
the web while texting was off got a skipped confirmation, not a late one.

## Replies (`inbound.ts`)

Every text to our number is stored (`direction:"in"`, body encrypted) and keyed
on its Telnyx message id, so a retried webhook is handled once.

| They text | What happens |
| --- | --- |
| STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE (the whole text) | Opted out; the opt-out confirmation, once. Short texts that say stop in other words ("Stop texting me", "please opt out") count too; CANCEL, END and QUIT only count on their own, so "Cancel my appointment" goes to the desk. |
| START, UNSTOP | Opted back in; the opt-in confirmation. |
| HELP, INFO | The HELP reply (Texting page; default from `sms-program.ts`). |
| YES, Y, CONFIRM | The latest appointment text to that number in 7 days whose lead is still booked for a time ahead: `confirmedAt` set (the confirmation calls stop), a "Confirmed by text" history line, and `confirm_reply`. Nothing to confirm: like any other text. |
| Anything else | A "They texted" line (encrypted, their words) on the lead we last texted (30 days), else their latest leads. No automatic answer. |

YES is not an opt-in word. Telnyx may also act on STOP itself (block later
texts, or send its own reply): check the messaging profile's opt-out settings so
people don't get two confirmations.

## Desk (`desk-client.tsx`, `appointments.ts`)

- **Booked** prompt: the approved spoken script (`VERBAL_OPT_IN_SCRIPT`, versioned
  by `VERBAL_SCRIPT_VERSION`) in a box, and "Read the script; they agreed to
  texts" (unticked). Ticked, the outcome carries `textsOk: true`: the consent is
  recorded first, then the booked text goes.
- **Update without a call** → "They agreed to texts (read script)" shows the
  same script and a confirm button (`POST …/leads/[leadId]/texts`).
- After a result is saved: booked → `appt_booked`; rescheduled or a new time →
  `appt_moved`; cancelled or clinic-cancelled → `appt_cancelled` (with the time
  that was cancelled); morning-of not reached → with consent `appt_missed` and
  off the front-desk text list (only once the text is sent), else they stay on
  it. Texting errors are logged and never fail the desk request.
- The lead's facts show **Texts**: "on (web form 12/2)", "on (agreed by phone)",
  "on (replied START)", "off (replied STOP)", "offers only (…)", "no consent".
- **Status texts** (Texting page): each desk status that can send a text has a
  switch. Booked, Rebooked and Cancelled start on (they always sent); Call back,
  No answer (and Voicemail) and Not interested start off. A status that's off
  sends nothing. Consent still decides per person: no-answer and not-interested
  texts are offers (offers consent, offers switched on, the monthly cap).
- **Reasons**: after **Not qualified**, **Not interested** and **Cancelled** the
  desk asks why, with **Skip**. Not qualified keeps the clinics' sheet words
  (`NQ_REASONS`); the other two lists are edited on the Texting page. The reason
  goes on the history entry (`LeadActivity.reason`; null when skipped, and the
  call-back kind on Call back). A skipped Not qualified leaves `Lead.lostReason`
  empty (the sheet says just "Not Qualified").

## Reminders cron

`GET /api/cron/sms-reminders` (`Bearer CRON_SECRET`; GitHub Actions every 15
minutes, `.github/workflows/sms-reminders.yml`). With texting off it queues
nothing. Otherwise, for booked leads with appointment consent and an appointment
in the next 3.5 days, `reminderDue` (`schedule.ts`) picks at most one reminder:

- `appt_d2` on the clinic-local day two days before, 10 AM to 8 PM, unless they
  booked in the last 24 hours;
- `appt_d1` the day before, 10 AM to 8 PM, unless booked in the last 12 hours;
- `appt_d0` the same day, 8 AM to 8 PM, with an hour or more to go, unless they
  booked earlier that day.

Once per (lead, kind, appointment time), so a moved appointment gets its own
reminders. "Booked at" is the latest `book` / `resch` / `appt` history entry.
Then it retries every queued text that's due (`processQueue`). Runs that did
anything log `sms.reminders.run` (counts only).

## Settings (super admin, `/call-center/texting`)

Stored on `CallCenterSettings`: `smsEnabled`, `marketingEnabled`,
`smsFromNumber` (E.164), `telnyxMessagingProfileId`, `smsHelpText` (null =
default). The page has the on/off switch (with a warning, and it refuses without
a number), the offers switch (turning texting off turns offers off), the number
picker (a clinic number or any typed number in the account), the HELP reply
editor (checked like every text), **Connect texting in Telnyx**, **Send a test
text**, and the latest 50 texts sent and 30 received.

### What Telnyx needs

1. `TELNYX_API_KEY` and `TELNYX_PUBLIC_KEY` (as for calls).
2. The number is assigned to the approved 10DLC campaign (Telnyx portal →
   Messaging → 10DLC). RevOS doesn't do this.
3. **Connect texting in Telnyx** finds the number
   (`GET /v2/phone_numbers?filter[phone_number]=…`). If it has a messaging
   profile, that profile's `webhook_url` is pointed at
   `${NEXT_PUBLIC_APP_URL}/api/webhooks/telnyx` with `webhook_api_version` "2";
   otherwise RevOS creates "RevOS texting" (US destinations only) and assigns the
   number to it (`PATCH /v2/phone_numbers/{id}/messaging`). The profile id is
   saved and sent with every text.

These request shapes follow Telnyx's OpenAPI spec but haven't been run against a
live account yet (tests use a fake). Things to check on the first real run: that
the phone-number search returns `messaging_profile_id`; that re-pointing a
shared profile's webhook doesn't take events away from something else using it;
and that `message.finalized` reports arrive (a report that arrived before RevOS
stored the message id would be missed; the text stays `sent`).

## Offers (super admin, `/call-center/texting/offers`)

Compose with live checks (`offerChecks`): starts with `Premier Wellness:`, ends
with `Reply STOP to opt out.`, 320 characters or fewer, no link shorteners
(bit.ly, tinyurl, t.co, goo.gl, ow.ly), no prescription drug names or
weight-loss claims (semaglutide, tirzepatide, GLP-1, Ozempic, Wegovy, Mounjaro,
Zepbound, "lose 20 lbs"), no "reply CANCEL", plain characters. Recipients: web
offers consent, not opted out, under this month's cap counting offers already
queued. Offers must be switched on, and the sender types SEND. One `offer` row is
queued per person; the queue sends them inside the offers window and caps.

## Flows' texts (`src/lib/flows/`, Admin → Flows)

The flows' account texts (welcome, receipt, renewal reminder, card declined,
card request) and win-back offers have one wording for every clinic, edited in
Admin → Flows → **Texts for every clinic** (`CallCenterSettings.flowTemplatesJson`).
A clinic can still change its own (Admin → Flows → the clinic); its "default"
is the every-clinic wording, so it follows later changes. Account texts go only
while Account texts are on.

**Card declined** (`failed_card`, with the patient's update-card link) goes after
a declined renewal (once per period) and after a declined payment-plan
installment (once per item, key `failed_card:schedule:<plan>:<item>`). A card
saved through the link goes on the subscription (its next retry uses it) and on
any active plan with a declined installment or no usable card (its later
installments use it; `payment_schedule.card_from_link`). A declined installment
itself isn't retried: staff collect it.

Telemetry: `ui.admin_flows.all_clinics_text_open`, `ui.admin_flows.dismiss`,
`flow.templates.update` / `flow.templates.update_refused`, the page view's
`allClinicsTextsChanged`.

## Telemetry

Status texts and reasons: `ui.texting.desk_text_open` (which text's editor),
`desk_texts.update` (`action`: template / status / reasons, and which),
`desk_texts.update_refused` (problem count), `ui.call_desk.reason` (`detail`:
`<status>:picked` or `<status>:skipped`). The page view `ui.texting.view` carries
`statusTextsOn` and `deskTextsChanged`. Sends are the usual `sms.*` rows with
the `status_*` kinds.

All in `AuditLog`. Views: `ui.texting.view`, `ui.texting_offers.view`.
Actions: `sms_settings.update` (`changed` field names), `sms_settings.update_refused`,
`sms_settings.telnyx_connect` (`ok`), `sms.test_sent`, `sms.offer_queued`
(`count`), `sms.offer_refused`. Sends: `sms.sent`, `sms.failed`, `sms.skipped`,
`sms.delivery_failed`, `sms.received` (keyword class only), `sms.reminders.run`.
Consent: `sms_consent.opt_in`, `sms_consent.opt_out`. Client events through
`POST /api/call-center/events`: `ui.desk.texts_script_open` (`from`: book /
update), `ui.desk.texts_consent_toggle` (`checked`), `ui.desk.texts_error`,
`ui.texting.error`, `ui.texting.dismiss` (a confirm dialog cancelled),
`ui.texting_offers.error` (`reason` codes). No message bodies or patient names
in any of them.

```sql
SELECT action, count(*) FROM "AuditLog"
WHERE (action LIKE 'sms%' OR action LIKE 'ui.texting%' OR action LIKE 'ui.desk.texts%')
  AND "createdAt" > now() - interval '7 days'
GROUP BY action ORDER BY action;
```

## Going live

1. `npm run db:push` against each environment's database (new tables and
   settings columns; Railway doesn't push schema changes).
2. Set the support phone and email (`SUPPORT_PHONE` / `SUPPORT_EMAIL` in
   `sms-program.ts`), or write the HELP reply on the Texting page.
3. Pick the number, **Connect texting in Telnyx**, assign the number to the
   campaign in Telnyx, send a test text, then turn texting on.
4. Add the `sms-reminders` workflow's secret (it uses `CRON_SECRET`, already set).
