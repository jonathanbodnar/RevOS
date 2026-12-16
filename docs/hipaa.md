# HIPAA / Compliance Runbook

What's built, what to configure, and what needs your action (BAAs, backups).
Companion to the security notes in [`operations.md`](./operations.md).

## Provider progress notes: current behavior

Providers can save notes under **Customer → Program chart → Progress notes**
for patients assigned to them in their clinic. Both the profile read and the
chart write use `customerScopeWhere`; see `src/lib/roles.ts` and
`src/app/api/clinic/customers/[id]/chart/route.ts`.

New note writes use AES-256-GCM when `FIELD_ENCRYPTION_KEY` is configured.
The production setting was confirmed present on September 22, 2026, without
reading patient records. This does not establish that every legacy note was
encrypted: old plaintext remains readable, and an absent key allows plaintext
writes. The audit helper logs views/edits but does not block an operation if
audit logging fails. Edits overwrite the week's note; the audit metadata records
that an edit occurred, not prior note text. Immutable note revisions and
signed/locked notes are not implemented.

The **Notes** tab on a customer profile is a separate, append-only feed
(`CustomerNote`, `src/app/api/clinic/customers/[id]/notes/`). Same access
rule (`customerScopeWhere`) and the same encryption at rest. A note is never
edited, so its date is the date it was written. Only its author or a super
admin can remove one, and removal is a soft delete (`deletedAt`,
`deletedById`) that keeps the ciphertext. `customer_note.create` /
`customer_note.delete` audit rows record the patient id, never the text.
Merging duplicate profiles moves notes to the surviving profile.

These controls do not by themselves establish HIPAA compliance. Confirm the
clinic/RevOS and applicable vendor BAAs, the HIPAA hosting configuration,
risk assessment, access controls, backup/restore procedures, retention policy,
and operational safeguards before approving clinical use. A signed BAA is
required for a cloud provider maintaining ePHI even if it cannot decrypt it;
see [HHS cloud guidance](https://www.hhs.gov/hipaa/for-professionals/special-topics/health-information-technology/cloud-computing/index.html).
Full note history/signing should also be evaluated for the intended clinical
record workflow and applicable recordkeeping requirements.

## Access control: one login across clinics

A clinic admin or provider who works at several clinics has one login and
acts in ONE clinic at a time, with their role at that clinic
([`auth-and-tenancy.md`](./auth-and-tenancy.md#one-login-across-clinics)).
What keeps each clinic's patients to its own staff:

- Every clinic-scoped query and guard uses the active clinic
  (`effectiveClinicId`) and the role there (`originalRole`), so a provider at
  Beta sees only their assigned patients **at Beta**, even if they are an
  admin at Alpha. `customerScopeWhere` adds the clinic to every customer read.
- The active clinic is chosen by the person but set only by the server: the
  JWT callback checks the `ClinicMembership` row on every request. A clinic
  they don't work at is refused (`clinic_membership.switch_denied`), and a
  removed membership ends on their next request.
- Every request, for every role, re-reads the login: a deactivated or deleted
  user is signed out on their next request (not when their 8-hour session
  runs out), and if the login can't be read that request is refused rather
  than trusting the role in the token (the session itself is kept, so a
  database blip doesn't sign everyone out).
- Only super admins grant or remove clinics (Admin → Users), and each change
  is audit-logged under the clinic it affects (`clinic_membership.add` /
  `.remove` / `.role_set`, `user.home_clinic.set`), so a clinic's audit log
  shows who gained or lost access there. A clinic admin can't reset the
  password of, or remove, a login shared with other clinics.
- Read logging is unchanged: `customer.view` rows carry the clinic the
  patient was opened in (the active clinic), and each switch is logged
  (`clinic_membership.switch`, from → to). `customer.view` also records which
  version of the page was shown (`metadata.view`: `staff`, `provider` or
  `front_desk`).
- The front desk (`FRONT_DESK`) gets only what taking a payment needs: a
  patient's name and contact, cards, holds and transactions. Their patient
  page doesn't load notes, the program chart, InBody scans, texts, plans or
  cancel requests at all, and every route that reads or writes those refuses
  them ([`auth-and-tenancy.md`](./auth-and-tenancy.md#the-front-desk)).
- Tests: `src/lib/clinic-membership.test.ts`.

## 1. Configuration (env vars)

Set these in the Railway environment. All are optional — each feature is a
no-op until its var is set — but production should set all of them.

| Var | Purpose | Notes |
| --- | --- | --- |
| `FIELD_ENCRYPTION_KEY` | Encrypts PHI free-text at rest (progress notes, Notes-tab notes, payment notes, InBody raw payloads, chat logs, call-desk notes, text message bodies) and the MFA secret. | 32 bytes, hex or base64: `openssl rand -hex 32`. **Never rotate without setting `FIELD_ENCRYPTION_KEY_PREVIOUS`** — old rows become unreadable. Store a backup copy outside Railway. |
| `FIELD_ENCRYPTION_KEY_PREVIOUS` | Comma-separated key(s) rotated away from. Reads fall back to these; writes always use the primary. | Required to rotate `FIELD_ENCRYPTION_KEY` without orphaning existing rows. Keep an old key here until you have re-encrypted every row under the new one. |
| `LUNARPAY_WEBHOOK_SECRET` / `INBODY_WEBHOOK_SECRET` | Webhook signature verification. | Endpoints now **fail closed** (503) when unset. |
| `CRON_SECRET` | Auth for all cron routes. | Must match the GitHub Actions repo secret. |
| `SECURITY_ALERT_WEBHOOK_URL` | Where security alerts go (Slack/on-call). | Fires on repeated login failures, impersonation start, wipe attempts, MFA disable, and an unreadable MFA secret. No PHI in the payload. |
| `AUDIT_RETENTION_DAYS` | Purge audit logs older than N days (never the `sms_consent.*` text consent rows). | HIPAA expects **≥6 years** — suggest `2555`. Unset = keep forever. |
| `CHAT_LOG_RETENTION_DAYS` | Purge assistant chat logs older than N days. | e.g. `365`. |
| `KPI_FLAG_RETENTION_DAYS` | Purge resolved/dismissed KPI flags older than N days. | e.g. `180`. |
| `FAILED_PAYMENT_WEBHOOK_INCLUDE_PII` | Re-include name/email/phone in the failed-payment hook. | Leave **unset** unless the receiver is BAA-covered; by default only ids + a profile link are sent. |
| `ANTHROPIC_API_KEY` | Enables the assistant's LLM answers (Training mode). | The model backend must be **BAA-covered** (Bedrock/Azure OpenAI or Anthropic under a BAA). Without it, chat still works (search + aggregate answers). |

## 2. Two-factor auth (built)

Super admins enroll under **Admin → Security**: scan the key into any
authenticator app, verify a code, done. MFA is enforced at login **only after
enrollment**, so an unenrolled or half-enrolled admin is never locked out.
Login also throttles after 8 failed attempts in 15 minutes and alerts on-call.

The one way an *enrolled* admin can be locked out is losing the encryption key
their secret was stored under — see [Rotating the key](#rotating-the-key) for
the symptom and the `--clear-mfa` recovery.

## 3. Encryption at rest (built)

`FIELD_ENCRYPTION_KEY` turns on AES-256-GCM field encryption for the sensitive
free-text columns. It's transparent: new writes encrypt, reads decrypt, and old
plaintext rows still read (lazy migration). A configured-but-malformed key
throws rather than silently storing plaintext.

### Rotating the key

Set `FIELD_ENCRYPTION_KEY` to the new key and move the old one into
`FIELD_ENCRYPTION_KEY_PREVIOUS` (comma-separated if there is more than one).
Reads try the primary first, then each previous key; writes always use the
primary, so rows re-encrypt under the new key as they are updated. Drop a key
from `_PREVIOUS` only once nothing is still encrypted under it.

**Rotating without this leaves the old rows permanently unreadable.** A value
encrypted under a discarded key still looks like valid ciphertext but fails its
GCM authentication tag; `decryptField` then returns `DECRYPT_FAILED` rather
than plaintext. Notably that includes `User.mfaSecret` — an admin whose secret
was encrypted under a lost key **cannot log in**, because no authenticator code
can ever validate. Recover with:

```
DATABASE_URL=... npx tsx scripts/reset-admin-password.ts <email> --clear-mfa
```

To find rows affected by a past rotation, look for values that begin with
`enc:v1:` and fail to decrypt under every configured key.

Still on the roadmap: encrypting **indexed identifiers** (email/phone) needs a
searchable-encryption scheme (deterministic/blind-index), which is a separate
migration — those columns stay queryable plaintext for now.

## 4. Row-Level Security (scaffolded, not enabled)

Postgres RLS is provided as defense-in-depth behind the app-code tenant
scoping, but is **intentionally not enabled** — turning it on without proving
it first would make every query return zero rows.

- Policies: [`prisma/rls/enable-rls.sql`](../prisma/rls/enable-rls.sql)
- Per-request clinic context: [`src/lib/prisma-rls.ts`](../src/lib/prisma-rls.ts)

Enable order (staging first): wire `prisma-rls.ts` into the client → apply the
SQL → exercise every role end-to-end → then production.

## 5. Data retention (built)

The nightly `GET /api/cron/retention` (in the GitHub Actions cron) purges per
the `*_RETENTION_DAYS` vars above. It deletes nothing until they're set.

## 6. Backup & disaster recovery (your action)

Code can't enable backups — do this in the Supabase dashboard:

1. **Enable Point-in-Time Recovery** (PITR) on the production project
   (Database → Backups). Note the retention window (e.g. 7 days).
2. Define **RPO/RTO**: with PITR, RPO ≈ minutes; set an RTO target (e.g. 4h).
3. **Test a restore** quarterly: restore to a scratch project, run the app
   against it, confirm data integrity. Record the run.
4. Railway logs are ephemeral and now PHI-scrubbed — they are not a backup.

## 7. Business Associate Agreements (your action)

Every third party that can see PHI needs a signed BAA before go-live:

| Party | What it sees | Action |
| --- | --- | --- |
| Supabase | Entire database | Sign the BAA and enable the HIPAA add-on/project controls; a regular paid plan alone is insufficient. See [Supabase's requirements](https://supabase.com/docs/guides/deployment/shared-responsibility-model#managing-healthcare-data). |
| Railway | App runtime + env secrets | Execute Railway's HIPAA BAA add-on and meet its shared-responsibility requirements. See [Railway compliance](https://docs.railway.com/enterprise/compliance#hipaa-baa). |
| LunarPay / Fortis | Patient name/email/phone + card | BAA with the merchant/processor. |
| InBody / LookinBody | Patient phone + body metrics | BAA with the vendor. |
| Failed-payment webhook receiver (Zapier) | Nothing by default now (ids + link only) | Keep PII off it, or sign a BAA and set `FAILED_PAYMENT_WEBHOOK_INCLUDE_PII=true`. |
| LLM backend (if chat AI enabled) | The user's typed question | Use a BAA-covered model backend only. |
| Slack (call center morning report) | Nothing: counts, clinic names and caller (staff) names only | Keep lead and patient names, phones and notes out of `morningReportText` (`team.test.ts` checks). |
| Slack (daily flash report, `FLASH_REPORT_SLACK_WEBHOOK_URL`) | Nothing: clinic, implementor (staff) name, day, counts, close ratio, down-payment totals, a link | No patient names or initials and never the notes in `flashSlackText` (`src/lib/flash/*.test.ts` check). The paper form's photo in #daily-flash-consults carried names; stop posting those photos. |
| Telnyx (call center, texting) | Lead names never; phone numbers, call audio in transit, caller ID and call metadata; text contents (clinic name, appointment date and time, address) | Request Telnyx's BAA (sales@telnyx.com); Telnyx only signs above a spend threshold. Until then: no call recording, and texts carry no treatment details (no drug or treatment names, no patient names; offers are checked for drug names and weight-loss claims). A clinic whose name names a treatment needs a texting name first. |
| Google (Workspace: the clinics' Google Sheets) | The Google Sheet sync ([`sheet-sync.md`](./sheet-sync.md)) copies lead and patient names, phone numbers, emails, appointment times, statuses and call notes into each clinic's Google Sheet, and reads them back. | **Open question:** needs a signed Google Workspace BAA, with the sheets owned in that Workspace (not personal Gmail accounts). Confirm who owns each clinic's sheet before turning the sync on for it. The sync key also sits in the sheet's script settings, visible to the sheet's editors. |

## Daily flash reports: what's stored

`/flash` ([`flash-report.md`](./flash-report.md)) stores, per consult, the
patient's **first name and last initial only** (as the paper form did), the
appointment time, the result, and for a sale the down payment, its date, how
it was paid and whether the signed RPA is filed. It may link the consult to the
call-center lead and the RevOS patient (ids only). The report's free-text
notes are encrypted (`encryptField`). Implementors see only the clinics in
`FlashAccess`; the admin view and its CSV (which includes first name + last
initial) are for super admins and billing, and each export is audit-logged.
Telemetry rows (`ui.flash.*`, `flash_report.*`) carry counts and choices,
never names or notes.

## 8. Audit (built)

Writes and now **reads** are logged: patient-profile views (`customer.view`,
with the active clinic's id), cross-clinic search (`customer.search`),
login/logout (`auth.login`/`auth.logout`), clinic switches
(`clinic_membership.switch`), plus all mutations. Clinic admins see their own clinic's log at
`/clinic/audit`; super admins see everything at `/admin/audit`.
