# Text reminders opt-in

Patients know RevOS as **Premier Wellness**, and every text (appointment texts
and marketing offers) is sent under that name through one Mixed A2P 10DLC
campaign on Telnyx. Carriers approve the
campaign only if they can see where people opt in and read the privacy policy
and terms behind it. These three public pages are that proof; the campaign
registration links to them.

| Page | Code | What it shows |
| --- | --- | --- |
| `/text-reminders` | `src/app/text-reminders/` | What texts people can get, a form (name, mobile, two unchecked consent boxes: appointment texts and offers) and how to stop. |
| `/privacy` | `src/app/privacy/page.tsx` | Privacy Policy, with the text messaging clause carriers look for. |
| `/terms` | `src/app/terms/page.tsx` | Terms, with the text terms for both kinds (frequency, rates, STOP, HELP, carrier liability). |

The login page footer links to all three.

## The wording

`src/lib/sms-program.ts` holds the brand name, the support phone and email
(while they're unset, the pages tell people to reply HELP instead; set both
before submitting the campaign, whose HELP message quotes them), the
message frequencies and the wording of both consent boxes
(`APPOINTMENT_DISCLOSURE`, `MARKETING_DISCLOSURE`, versioned together by
`DISCLOSURE_VERSION`). The Telnyx campaign quotes the same wording, so change
them together, and give any change to the box wording a new version.

Both boxes are optional: the form submits without them and records a no.
Carriers reject forms that make text consent a condition of submitting.

The boxes are separate because marketing texts need prior express written
consent (TCPA). Offers consent comes from this form's offers box, or from a
YES text: a spoken yes on a booking call turns on appointment texts, and the
confirmation text it sends asks them to reply YES for offers (Telnyx's double
opt-in for verbal marketing consent, Dec 17 2026). The Telnyx campaign
describes the spoken opt-in; this page shows the script and both texts.

## Consent records

`POST /api/public/sms-consent` writes one `AuditLog` row per submission:

- `action`: `sms_consent.opt_in` when either box was checked, otherwise
  `sms_consent.declined`
- `targetType` `"Phone"`, `targetId` the 10-digit number
- `metadata`: name, `appointments` and `marketing` (true or false),
  `source` (`web:/text-reminders`), both boxes' exact wording (`disclosures`)
  and their version, the privacy and terms URLs, IP and user agent

These rows are the permanent record. After saving one, the route sets the
number's current state in `SmsConsent` to exactly the boxes checked, and any yes
gets the opt-in confirmation text ("Premier Wellness: You're signed up for
texts from us. …"). Texting checks `SmsConsent` before every text
(`appointments` for appointment texts, `marketing` for offers); a texting
problem never fails the form. STOP replies add `sms_consent.opt_out` rows,
START replies and spoken yeses on calls add `sms_consent.opt_in` rows (with
`source` `sms:START` / `desk:verbal`). See [`texting.md`](./texting.md#consent-consentts).
The audit retention purge (`src/lib/retention.ts`) never deletes
`sms_consent.*` rows.

## Spoken opt-in on a call

The campaign also approved a script the scheduler reads word for word on a
booking call (`VERBAL_OPT_IN_SCRIPT` in `sms-program.ts`, versioned by
`VERBAL_SCRIPT_VERSION`). The desk shows it verbatim and records a yes with the
script, its version, the staff member, clinic and lead. It covers appointment
texts only.

The route allows 5 submissions per IP per 10 minutes. A hidden field catches
form-filling bots: they get a normal success response and nothing is saved.

## Telemetry

All rows are in `AuditLog` with `actorRole = "PUBLIC"`:

| Event | When |
| --- | --- |
| `ui.text_reminders.view`, `ui.privacy.view`, `ui.terms.view` | Each page view (server side; `metadata.referrer` is the referring host). |
| `ui.text_reminders.consent_toggle` | A consent box is checked or unchecked (`box`: `appointments` or `marketing`; `checked`). |
| `ui.text_reminders.error` | The form shows an error (`reason`: `missing_name`, `invalid_phone`, `rate_limited`, `stale_page`, `server`, `network`). |
| `ui.text_reminders.rejected` | The server refused a submission (`reason`, `ip`). |
| `ui.public_page.link_open` | A link on a public page or the login footer is tapped (`from`, `to`). |
| `sms_consent.opt_in`, `sms_consent.declined` | A submission was saved. |

```sql
SELECT action, count(*) FROM "AuditLog"
WHERE "actorRole" = 'PUBLIC' AND "createdAt" > now() - interval '7 days'
GROUP BY action ORDER BY action;
```
