# API & Route Reference

Every route in the app, grouped by area. Guards are defined in
[`auth-and-tenancy.md`](./auth-and-tenancy.md).

Guard legend:
- **Super admin** = inline `getSession()` + `originalRole === "SUPER_ADMIN"` check.
- **`requireSuperAdminApi`** / **`requireSuperAdminClinicApi`** / **`requireClinicApi`** / **`requireClinicAdminApi`** = the `api-guard.ts` helpers. Clinic guards scope by the session's active clinic and check the role there ([one login across clinics](./auth-and-tenancy.md#one-login-across-clinics)). `requireClinicApi` refuses the front desk (`FRONT_DESK`) unless a route passes `{ allowFrontDesk }`; only the eight payment handlers marked so below do ([the front desk](./auth-and-tenancy.md#the-front-desk)).
- **Token (public)** = no session; access is gated by an unguessable `[token]` in the URL.
- **Open** = no session and no token; input is validated and rate-limited per IP.
- **Secret** = shared-secret / signature check (cron / webhooks).

---

## 1. Page routes (`src/app/**/page.tsx`)

### Auth
| Path | Purpose |
| --- | --- |
| `/` | Root — routes user to the right home based on session. |
| `/login` | Credentials sign-in form. |

### Super admin — layout guard `requireSuperAdmin` (`/admin/*`)
| Path | Purpose |
| --- | --- |
| `/admin` | Global overview / dashboard. |
| `/admin/customers` | Cross-clinic patient search; unassigned patients get an Assign clinic picker instead of Open. |
| `/admin/reports` | Revenue-share reporting center (filters, per-patient, clinic balances). |
| `/admin/clinics` | List clinics (with impersonate / delete). |
| `/admin/clinics/new` | Create a clinic + initial clinic admin. |
| `/admin/clinics/[id]/edit` | Edit clinic details + revenue-share config. |
| `/admin/implementors` | Manage sales implementors + commissions. |
| `/admin/inbody` | InBody test inbox: webhook URL, connection test, sync, map/refetch. |
| `/admin/payment-links` | Global (super-admin-owned) reusable payment/master links. |
| `/admin/audit` | Audit log viewer. |
| `/admin/flash-reports` | Implementors' daily flash reports: list, monthly summaries, outside payments, CSV (super admin and billing; guard `requireFlashReportsPage`). |
| `/admin/flash-reports/[id]` | One flash report, read-only. |
| `/admin/payouts` | Clinic balances, payout runs, invoices to clinics (super admin and billing). See [`payouts.md`](./payouts.md). |
| `/admin/payouts/[id]` | One payout run: lines, totals, settle / reopen, CSV. |
| `/admin/payouts/invoices/[id]` | One invoice: what it's for, payments, record a payment, void. |
| `/admin/payouts/import` | Import a revenue workbook: preview, apply, undo (super admin). |
| `/admin/payouts/import/[id]` | An import's match report. |
| `/admin/payroll` | Implementor payroll runs (super admin and billing). |
| `/admin/payroll/[id]` | One payroll run by implementor: commissions, bonuses, mark paid, CSV. |

### Clinic workspace — layout guard `requireClinicContext` (`/clinic/*`)
| Path | Purpose |
| --- | --- |
| `/clinic` | Clinic overview. |
| `/clinic/customers` | Customer list. The front desk's home (all patients; no "+ Add customer" or CSV for them). |
| `/clinic/customers/new` | Create a customer (not the front desk). |
| `/clinic/customers/[id]` | Customer detail: payment methods, charges, subs, schedules, holds, InBody, care credits, merge, edit. Tabs: Overview, Notes (dated feed), Program chart, InBody; `?tab=notes\|chart\|inbody` opens one directly. The front desk gets cards, holds, transactions and the one-time charge only, no tabs (`patientPageParts`). |
| `/clinic/leaderboard` | Patients ranked by InBody improvement, first scan to latest (`?metric=`, `?showInactive=1`). Clinic admins + impersonating super admins; providers are redirected. See [`inbody.md`](./inbody.md#leaderboard). |
| `/clinic/charges` | All transactions for the clinic. |
| `/clinic/subscriptions` | All subscriptions. |
| `/clinic/installments` | All payment schedules (installment plans). |
| `/clinic/invoices` | Payment links (invoices) list + create. |
| `/clinic/invoices/[id]` | Payment link detail. |
| `/clinic/team` | Clinic team: clinic admins and the front desk, each with their role (add, edit, change role, remove). Lists those who work here from another clinic too ("Managed by RevOS"; not editable here). Clinic admins only (`requireClinicAdminContext`). |
| `/clinic/settings` | Clinic settings (logo, contact info). |
| `/clinic/earnings` | Live earnings: share, implementor fees, Automations, payouts, invoices, balance, every line (clinic admins). |
| `/clinic/api` | The clinic API's keys (make, revoke) and its docs (clinic admins). |

### Public — token-gated (`/pay/*`)
| Path | Purpose |
| --- | --- |
| `/pay/[token]` | Customer-facing hosted payment link (pay / subscribe / master). |
| `/pay/save-card/[token]` | Customer-facing add-a-card page (Fortis Elements). |
| `/pay/success` | Return after successful hosted checkout. |
| `/pay/cancel` | Return after cancelled hosted checkout. |

### Public — open, Premier Wellness pages (see [`text-reminders.md`](./text-reminders.md))
| Path | Purpose |
| --- | --- |
| `/text-reminders` | Opt-in page for appointment texts and offers (the A2P 10DLC campaign's call to action). |
| `/privacy` | Privacy Policy, including the text messaging clause carriers require. |
| `/terms` | Terms, including the appointment text program terms. |

---

## 2. API routes (`src/app/api/**/route.ts`)

### `admin/*` — super admin
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| POST | `/api/admin/clinics` | Super admin | Create clinic + initial clinic admin. |
| PATCH / DELETE | `/api/admin/clinics/[id]` | Super admin | Update / delete a clinic. |
| POST / DELETE | `/api/admin/clinics/[id]/logo` | Super admin | Upload / remove clinic logo. |
| PUT | `/api/admin/clinics/[id]/default-provider` | Super admin | Set or clear the clinic's default provider; `assignExisting` also assigns every current patient. |
| PUT | `/api/admin/clinics/[id]/automations` | Super admin | RevOS Automations tier on/off, monthly fee, start date. |
| POST | `/api/admin/payouts/runs` | Super admin, billing | Start a draft payout run (clinic, first and last Central day). |
| POST / DELETE | `/api/admin/payouts/runs/[id]` | Super admin, billing (reopen: super admin) | `refresh` / `settle` (with the reviewed total) / `reopen`; delete a draft. |
| POST | `/api/admin/payouts/invoices` | Super admin, billing | A one-off invoice to a clinic. |
| POST | `/api/admin/payouts/invoices/[id]` | Super admin, billing | Record a payment / void. |
| POST | `/api/admin/payroll/runs` | Super admin, billing | Start a payroll run. |
| POST / DELETE | `/api/admin/payroll/runs/[id]` | Super admin, billing (reopen: super admin) | `refresh` / `add_bonus` / `remove_bonus` / `pay` / `reopen`; delete a draft. |
| POST | `/api/admin/payouts/import` | Super admin | Revenue workbook: preview (`apply: false`) or import. |
| DELETE | `/api/admin/payouts/import/[id]` | Super admin | Undo an import. |
| GET | `/api/admin/customers/search` | `requireSuperAdminApi` | Cross-clinic customer search. |
| POST | `/api/admin/customers/[id]/move-clinic` | Super admin | Move a patient and their billing history to another clinic. Given the clinic the patient is already in, attaches their unassigned charges/subscriptions/schedules instead (audit `customer.attach_unassigned`). |
| POST | `/api/admin/impersonate/start` | Super admin | Begin impersonating a clinic (audit). |
| POST | `/api/admin/impersonate/stop` | Super admin | Stop impersonating (audit). |
| GET / POST | `/api/admin/implementors` | Super admin | List / create implementors. |
| PATCH / DELETE | `/api/admin/implementors/[id]` | Super admin | Update / delete implementor. |
| GET / POST | `/api/admin/reports` | Super admin | List / save report definitions. |
| DELETE | `/api/admin/reports/[id]` | Super admin | Delete a saved report. |
| GET / POST | `/api/admin/payment-links` | Super admin | List / create global payment links. |
| DELETE | `/api/admin/payment-links/[id]` | Super admin | Disable a global payment link. |
| POST | `/api/admin/advanced-costs` | Super admin | Log an advanced cost. |
| DELETE | `/api/admin/advanced-costs/[id]` | Super admin | Delete an advanced cost. |
| POST | `/api/admin/clinic-payouts` | Super admin, billing | Record a payout to a clinic by hand. 409 `covered_by_payout_runs` for a date on or after the clinic's first payout run's start (settle the run instead). |
| DELETE | `/api/admin/clinic-payouts/[id]` | Super admin | Delete a payout. |
| POST | `/api/admin/inbody/connection-test` | `requireSuperAdminApi` | Test InBody API credentials. |
| POST | `/api/admin/inbody/sync-today` | `requireSuperAdminApi` | Pull today's InBody measurements. |
| POST | `/api/admin/inbody/backfill` | `requireSuperAdminApi` | Re-fetch up to 500 historical tests that still lack metrics. |
| POST | `/api/admin/inbody/tests/[id]/map` | `requireSuperAdminApi` | Map/unmap a test to a customer. |
| POST | `/api/admin/inbody/tests/[id]/refetch` | `requireSuperAdminApi` | Re-fetch a test's results. |
| POST / GET | `/api/admin/lunarpay/reconcile-subscriptions` | `requireSuperAdminApi` | Manually run subscription reconciliation. |
| POST / GET | `/api/admin/lunarpay/probe-transactions` | `requireSuperAdminApi` | Diagnostic probe of LunarPay transactions. |
| POST | `/api/admin/wipe-test-data` | Super admin | Destructive: wipe test data. |

### `clinic/*` — clinic workspace
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| POST | `/api/clinic/customers` | `requireClinicApi` (not the front desk) | Create a customer. |
| PATCH / DELETE | `/api/clinic/customers/[id]` | `requireSuperAdminClinicApi` | Edit / delete a customer (delete refused while settled payouts or paid payroll include them). |
| POST / DELETE | `/api/clinic/customers/[id]/outside-payments[/opId]` | `requireSuperAdminClinicApi` | Log / remove a sale paid at the clinic (cash, Cherry, PatientNow, other). |
| POST / DELETE | `/api/clinic/api-keys[/id]` | `requireClinicAdminApi` | Make (key shown once) / revoke a clinic API key. |
| GET | `/api/clinic/earnings/csv?p=` | `requireClinicAdminApi` | The clinic's earnings lines as CSV. |
| GET | `/api/v1/clinic/earnings\|payments\|subscriptions\|payouts\|invoices` | Clinic API key (`Bearer`) | The read-only clinic API ([`payouts.md`](./payouts.md)). |
| POST | `/api/clinic/customers/[id]/merge` | `requireSuperAdminClinicApi` | Merge two customer records. |
| POST | `/api/clinic/customers/[id]/intention` | `requireClinicApi({ allowFrontDesk })` | Mint a Fortis tokenization intention (in-admin add card). |
| POST | `/api/clinic/customers/[id]/payment-methods` | `requireClinicApi({ allowFrontDesk })` | Save a tokenized payment method. |
| PATCH | `/api/clinic/customers/[id]/payment-methods/[pmId]` | `requireClinicApi` (not the front desk) | Set default / update a method. |
| DELETE | `/api/clinic/customers/[id]/payment-methods/[pmId]` | `requireSuperAdminClinicApi` | Remove a payment method. |
| POST | `/api/clinic/customers/[id]/payment-methods/[pmId]/reassign` | `requireSuperAdminClinicApi` | Reassign a card to another customer profile. |
| POST | `/api/clinic/customers/[id]/charges` | `requireClinicApi({ allowFrontDesk })` + `denyProvider` | One-time charge. A future `scheduledDate` (a one-payment plan) is 403 for the front desk. |
| POST | `/api/clinic/customers/[id]/subscriptions` | `requireClinicApi` (not the front desk) + `denyProvider` | Create a subscription. |
| POST | `/api/clinic/customers/[id]/holds` | `requireClinicApi({ allowFrontDesk })` + `denyProvider` | Create an auth hold. |
| POST | `/api/clinic/customers/[id]/holds/[holdId]/capture` | `requireClinicApi({ allowFrontDesk })` + `denyProvider` | Capture a hold. |
| POST | `/api/clinic/customers/[id]/holds/[holdId]/void` | `requireClinicApi({ allowFrontDesk })` + `denyProvider` | Void a hold. |
| POST | `/api/clinic/customers/[id]/invoices` | `requireClinicApi` (not the front desk) | Generate a payment link for the customer. |
| POST / DELETE | `/api/clinic/customers/[id]/save-card-link` | `requireClinicApi({ allowFrontDesk })` | Create / disable a save-card link. |
| POST | `/api/clinic/customers/[id]/notes` | `requireClinicApi` + `customerScopeWhere` | Add a note to the patient's Notes feed (encrypted; audit logs no text). |
| DELETE | `/api/clinic/customers/[id]/notes/[noteId]` | `requireClinicApi` + `customerScopeWhere`; author or super admin | Remove a note from the feed (soft delete). |
| POST | `/api/clinic/customers/[id]/care-credits` | `requireSuperAdminClinicApi` | Log a care-credit payment. |
| DELETE | `/api/clinic/customers/[id]/care-credits/[ccId]` | `requireSuperAdminClinicApi` | Delete a care-credit entry. |
| POST | `/api/clinic/charges/[id]/refund` | `requireSuperAdminClinicApi` | Refund a charge (full/partial). |
| POST | `/api/clinic/subscriptions/[id]/cancel` | `requireSuperAdminClinicApi` | Cancel a subscription. |
| POST | `/api/clinic/subscriptions/[id]/reschedule` | `requireSuperAdminClinicApi` | Change next payment date. |
| POST | `/api/clinic/subscriptions/[id]/swap-card` | `requireSuperAdminClinicApi` | Change the funding card. |
| GET | `/api/clinic/schedules/[id]` | `requireSuperAdminClinicApi` | Get a payment schedule. |
| POST | `/api/clinic/schedules/[id]/cancel` | `requireSuperAdminClinicApi` | Cancel a schedule. |
| POST | `/api/clinic/schedules/[id]/reschedule` | `requireSuperAdminClinicApi` | Reschedule a schedule. |
| POST | `/api/clinic/payment-links` | `requireClinicAdminApi` | Create a reusable payment link. |
| DELETE | `/api/clinic/payment-links/[id]` | `requireClinicAdminApi` | Disable a payment link. |
| GET / POST | `/api/clinic/team` | `requireClinicAdminApi` | List / add clinic team members: `role` `CLINIC_ADMIN` (default) or `FRONT_DESK` (list includes those who work here through a membership, with their role here). Audit `team.member.add` (`metadata.role`). |
| PATCH / DELETE | `/api/clinic/team/[id]` | `requireClinicAdminApi` | Update (name, email, password, `role`: clinic admin ↔ front desk, never your own) / remove a team member whose home is this clinic; 403 for a login that also works at other clinics. Audit `team.member.update`, `team.member.role_set` (`metadata.from/to`), `team.member.remove`. |
| PATCH | `/api/clinic/settings` | `requireClinicAdminApi` | Update clinic settings. |
| POST / DELETE | `/api/clinic/settings/logo` | `requireClinicAdminApi` | Upload / remove clinic logo. |

### `call-center/*` — call center (`SUPER_ADMIN` or `CALL_AGENT` with that clinic)
Guard: `clinicRoute()` (`src/lib/call-center/route-helpers.ts`) → 401 signed out,
403 other roles, 404 for a clinic the agent can't work. Pages live under
`/call-center` (clinic picker), `/call-center/[clinicId]` (Today),
`/leads`, `/report`, `/import`, `/rules`, and `/call-center/phone-setup`,
`/call-center/texting`, `/call-center/texting/offers` (super admin; see
[`texting.md`](./texting.md)).

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/call-center/[clinicId]/desk` | The day's list, current lead (claimed), tally, rules. `?focus=<leadId>` opens a lead. |
| GET, POST | `/api/call-center/[clinicId]/leads` | List/search leads; add one. |
| GET | `/api/call-center/[clinicId]/leads/[leadId]` | Lead detail and history. |
| POST | `/api/call-center/[clinicId]/leads/[leadId]/outcome` | Log a call result (frees the agent's line; continues auto-dial). `textsOk: true` records a spoken yes to texts. Sends the booked / moved / cancelled / not-reached text. |
| POST | `/api/call-center/[clinicId]/leads/[leadId]/update` | Showed / clinic cancelled / no-show / recycle, status, priority, appointment time (cancel and a new time text the patient). |
| POST | `/api/call-center/[clinicId]/leads/[leadId]/texts` | "They agreed to texts (read script)": records the spoken yes (`scriptVersion` must be current) and sends the opt-in confirmation. |
| POST | `/api/call-center/[clinicId]/leads/[leadId]/skip` | Skip for now. |
| POST | `/api/call-center/[clinicId]/more` | Add 25 new leads to today's list. |
| GET, PUT | `/api/call-center/[clinicId]/rules` | Read / save the clinic's call rules (audited). |
| GET | `/api/call-center/[clinicId]/report` | Day tally, booked list, week. |
| GET, POST | `/api/call-center/[clinicId]/dialer` | Line state (polled; heartbeat) / `start`, `end`, `dial`, `hangup`, `auto`, `pause`. |
| POST | `/api/call-center/phone/token` | 24-hour Telnyx JWT for the agent's browser phone. |
| GET, POST | `/api/call-center/admin/telnyx` | Super admin: setup status / create Telnyx objects. |
| GET, POST | `/api/call-center/admin/numbers` | Super admin: search numbers / buy or attach one for a clinic. |
| DELETE | `/api/call-center/admin/numbers/[id]` | Super admin: take a number off a clinic (stays in Telnyx). |
| PUT | `/api/admin/users/[id]/call-center` | Super admin: set a call center user's clinics, and `isCallDirector`. |
| PUT | `/api/admin/users/[id]/clinics` | Super admin: a clinic admin's, provider's or front desk's home clinic and role, and the clinics they also work at with a role at each (`ClinicMembership`). Moving the home clinic needs `keepOldHome`. Audit: `clinic_membership.add` / `.remove` / `.role_set`, `user.home_clinic.set`. |
| GET | `/api/call-center/team` | Directors: the Team report (`?day=YYYY-MM-DD`, default the last work day) plus its Slack text. |
| GET, PUT | `/api/call-center/goals` | Directors: a month's goals for their clinics (`?month=YYYY-MM`) / save them and the daily caller goals (audited). |
| POST | `/api/call-center/events` | Call-center users: record a whitelisted tap or error (copy buttons, desk errors, the sheet sync card, the texting script and consent box, texting page errors). |
| GET, POST, PATCH, DELETE | `/api/call-center/[clinicId]/sheet-sync` | Google Sheet sync: status (never the key) / make a key (shown once; replaces the old one) / set the status words / turn the key off. Audited. |
| GET, PUT | `/api/call-center/admin/texting` | Super admin: texting settings / save them (switches, number, HELP reply; audited). |
| POST | `/api/call-center/admin/texting/connect` | Super admin: point the texting number's Telnyx messaging profile at our webhook (creates one if needed). |
| POST | `/api/call-center/admin/texting/test` | Super admin: send the test text to a typed number. |
| GET, POST | `/api/call-center/admin/texting/offers` | Super admin: offer recipient count / queue an offer (`confirm: "SEND"`). |

Import, integration and connect-link routes: [`call-center-import.md`](./call-center-import.md).

### `flash/*` — daily flash report (`SUPER_ADMIN` or `IMPLEMENTOR` with that clinic)
Guard: `flashRoute()` (`src/lib/flash/route-helpers.ts`) → 400 bad path param,
401 signed out, 403 other roles or a deactivated user, 404 for a clinic the
implementor isn't on. Page: `/flash?clinic=<id>&day=YYYY-MM-DD` (guard
`requireFlashPage`). See [`flash-report.md`](./flash-report.md).

| Method | Path | Purpose |
| --- | --- | --- |
| PUT | `/api/flash/[clinicId]/report` | Autosave the whole report (`day`, `rows`, `notes`). 409 once a report submitted on an earlier day is locked. Logged at most every 10 minutes per report (`flash_report.save`). |
| POST | `/api/flash/[clinicId]/report/submit` | Save, stamp `submittedAt`, update the call center's leads, post to Slack (`flash_report.submit`, `flash_report.slack`). 400 with `problems` when a Sold row lacks its down payment or method. |
| POST | `/api/flash/events` | Flash users: record a tap or error (`ui.flash.*`, whitelisted). |
| GET | `/api/admin/flash-reports/export` | Super admin and billing: CSV of consult rows on submitted reports (`from`, `to`, `clinicId`, `implementorId`); logged as `flash_report.export`. |
| PUT | `/api/admin/users/[id]/flash` | Super admin: set an implementor's clinics and Implementor record (`user.flash_access`). |

### `public/*` — token-gated (no session)
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| POST | `/api/public/payment-link/[token]` | Token | Submit a hosted payment-link payment (payment/subscription/combined/master). |
| POST | `/api/public/payment-link/[token]/intention` | Token | Mint a Fortis tokenization intention for the link. |
| POST | `/api/public/save-card/[token]` | Token | Save a card via a save-card link. |
| POST | `/api/public/save-card/[token]/intention` | Token | Mint a tokenization intention for save-card. |
| POST | `/api/public/sms-consent` | Open, 5 per IP per 10 min | Record a yes or no from `/text-reminders` as an `sms_consent.*` AuditLog row; set `SmsConsent` and send the opt-in confirmation. |
| POST | `/api/public/events` | Open, whitelisted events, 60 per IP per min | Taps and errors on the public pages (`ui.*` AuditLog rows). |
| POST | `/api/events` | Signed in, whitelisted events, 120 per user per min | Taps, opens and errors on signed-in pages (`ui.*` AuditLog rows with the session's active clinic, `src/components/track.ts`), incl. `ui.clinic_switcher.open/dismiss/error`, `ui.admin_user_clinics.open/cancel/error`, and the patient page's payment tools and the Team page: `ui.add_card.open/close/error`, `ui.card_link.copy/cancel/error`, `ui.charge_form.error`, `ui.holds.open/cancel/error`, `ui.clinic_team.open/cancel/role/error`, `ui.admin_users.role/error`. |

### `sheet-sync/v1/*` — the clinic's Google Sheet (`Bearer` sync key)
See [`sheet-sync.md`](./sheet-sync.md). 401 for a missing, made-up or turned-off key; 120 requests per key per 10 min.

| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| GET | `/api/sheet-sync/v1/config` | Sync key | Clinic name, status words for the dropdown, time zone. |
| POST | `/api/sheet-sync/v1/push` | Sync key, 3 MB, ≤ 500 rows | Rows the sheet added or a person edited; answers each row's RevOS lead id. |
| GET | `/api/sheet-sync/v1/pull` | Sync key | Leads the desk changed since `?since=` (cursor), ≤ 1,000 a page, in the sheet's words. |
| POST | `/api/sheet-sync/v1/event` | Sync key | The sheet's RevOS menu items and failures (`ui.sheet_sync.script_*` AuditLog rows). |

### `webhooks/*` — external senders (`Secret`)
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| POST | `/api/webhooks/lunarpay` | HMAC (`LUNARPAY_WEBHOOK_SECRET`) | Handle payment/charge/subscription/checkout events. |
| POST | `/api/webhooks/inbody` | Secret header + `Account` match | Ingest a LookinBody scan notification. |
| POST | `/api/webhooks/telnyx` | Ed25519 signature (`TELNYX_PUBLIC_KEY`, 503 if unset) | Call events for the dialer and the agents' browser phones; texting delivery reports and replies (`message.*`). |

> `/webhooks/lunarpay` and `/webhooks/inbody` (no `/api` prefix) are **aliases**
> that re-export `POST` from the `/api/webhooks/*` handlers — same behavior. They
> exist because LunarPay / LookinBody registration examples use the shorter path.

### `cron/*`
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| GET | `/api/cron/reconcile-subscriptions` | `Bearer CRON_SECRET` (503 if unset) | Nightly backfill of recurring charges. Scheduled by `vercel.json`. |
| POST | `/api/cron/backfill-fortis-ids?dryRun=1\|0&limit=N&cursor=` | `Bearer CRON_SECRET` (503 if unset) | One time, before LunarPay is removed: Fortis transaction ids for Charge rows from LunarPay days, read from LunarPay and checked at Fortis, never overwriting; amount, date (±2 days) and card last four must match ([`fortis.md`](./fortis.md#before-removing-lunarpay-backfill-fortis-ids-one-time)). Dry run unless `dryRun=0`; ~55 s per batch, then a resume cursor; 503 + resume cursor on refused credentials or 429. One `fortis_backfill.write` audit row per write. Run by the **Backfill Fortis ids** workflow. |
| GET | `/api/cron/call-center-morning-report` | `Bearer CRON_SECRET` (503 if unset) | The call center's morning report to Slack ([`call-center.md`](./call-center.md#morning-report)). `?force=1` resends. 502 if Slack rejects it. |
| GET | `/api/cron/sms-reminders` | `Bearer CRON_SECRET` (503 if unset) | Appointment reminder texts and the text queue, every 15 minutes ([`texting.md`](./texting.md#reminders-cron)). Nothing while texting is off. |

### `auth/*`, `health/*`, `debug/*`
| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| GET/POST | `/api/auth/[...nextauth]` | NextAuth | Sign-in / session endpoints. `POST /api/auth/session` with `{ data: { clinicId } }` (the clinic switcher's `update()`) switches a clinic admin's or provider's active clinic after the JWT callback checks the membership (`clinic_membership.switch` / `.switch_denied`). |
| GET | `/api/health` | None | Liveness check. |

⚠️ The two flagged endpoints are unauthenticated by design for debugging and
must be removed before going live (see [`operations.md`](./operations.md)).
