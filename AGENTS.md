# AGENTS.md — RevOS

> Entry point for AI coding agents (Codex, Cursor, Claude, etc.) working in this
> repository. Read this file first. It gives you the mental model, the ground
> rules, and links to the full documentation graph under [`docs/`](./docs).

## 1. What RevOS is (one paragraph)

RevOS is a **multi-tenant clinic platform with integrated billing**. A single
**super admin** company (RevOS) onboards **clinics**; each clinic manages its own
**customers** (patients). All money moves through **one shared Fortis merchant
account** (Premier Wellness's), and RevOS runs its own subscription and
installment billing (card data is tokenized by Fortis Elements — raw PANs never
touch RevOS). On top
of raw payments, RevOS runs a **revenue-share reporting** engine (splitting each
payment between RevOS and the clinic, netting out implementor commissions,
advanced costs, and payouts) and an **InBody** body-composition integration that
ingests scan results and auto-pairs them to customers by phone number.

## 2. Tech stack

| Layer | Choice |
| --- | --- |
| Framework | Next.js 15 (App Router), React 18, TypeScript (strict) |
| Styling | Tailwind CSS |
| ORM / DB | Prisma → PostgreSQL (Supabase-hosted; pooled URL at runtime, direct URL for migrations) |
| Auth | NextAuth (Credentials provider, JWT sessions), bcryptjs |
| Validation | Zod |
| Hosting | Railway (`ample-solace`: production = revosportal.com/main, Dev = dev.revosportal.com/dev); crons via GitHub Actions (`.github/workflows/`: `billing-cron.yml`, `nightly-cron.yml`, …) |
| External APIs | Fortis (payments, direct) + Fortis Elements (card tokenization), LookinBody / InBody Web API, Telnyx |

## 3. Repository map

```
RevOS/
├── AGENTS.md                ← you are here
├── README.md                Human-facing quickstart
├── FUTURE_SCOPE.md          Unbuilt roadmap (charting, KPIs, eLearning, chat, HIPAA infra)
├── docs/                    ← FULL documentation graph (read these before large changes)
│   ├── README.md            Docs index + how the docs link together
│   ├── architecture.md      System overview + diagrams (module map, request lifecycle, tenancy)
│   ├── data-model.md        Prisma models + ER diagram + money conventions
│   ├── auth-and-tenancy.md  Roles, sessions, impersonation, route guards
│   ├── api-reference.md     Every page route + API route (method, guard, purpose)
│   ├── fortis.md            Fortis direct, RevOS's billing rules, Admin → Fortis billing, the move off LunarPay
│   ├── payments.md          Charges/subs/schedules/holds/links, fees, failed charges, LunarPay-era records
│   ├── reporting.md         Revenue-share math (the clinic-balance formula lives here)
│   ├── inbody.md            InBody ingestion, phone auto-pairing, admin tooling
│   ├── call-center.md       Call desk, call rules, Telnyx dialer (RevOS 2.0)
│   ├── call-center-import.md  Lead import, clinic connect link, CRM connectors
│   ├── flash-report.md      Implementors' daily flash report (/flash), admin view
│   ├── sheet-sync.md        Two-way sync with each clinic's Google Sheet (Apps Script)
│   ├── operations.md        Env vars, commands, cron, deploy, security caveats
│   └── glossary.md          Domain vocabulary (down payment, care credit, master link, …)
├── prisma/
│   ├── schema.prisma        Source of truth for the data model
│   └── seed.ts              Creates the first super admin
├── scripts/e2e-smoke.mjs    Smoke test script
├── src/
│   ├── app/                 App Router: pages, layouts, and /api route handlers
│   ├── components/          Shared UI (AppShell, sidebar nav, icons, csv/copy buttons)
│   └── lib/                 Server logic (see §5)
└── .github/workflows/       The schedulers (billing, nightly KPIs/retention, texts, reports)
```

## 4. Mental model (the four subsystems)

1. **Tenancy & auth** — `SUPER_ADMIN` vs `CLINIC_ADMIN` / `PROVIDER` /
   `FRONT_DESK`. Super admins can *impersonate* a clinic (audit-logged) to
   operate inside its workspace. Clinic staff who work at several clinics have
   one login with a role per clinic (`ClinicMembership`); the session acts in
   one active clinic at a time and every guard uses the role there. The front
   desk only takes payment (cards, one-time charges, holds); every clinic route
   and page refuses them unless it opts in (`allowFrontDesk`). Role checks are
   allow-lists, never "not a provider". See
   [`docs/auth-and-tenancy.md`](./docs/auth-and-tenancy.md).
2. **Payments** — `src/lib/payments.ts` over the Fortis client
   (`src/lib/fortis.ts`), Premier Wellness's one merchant account; Fortis
   Elements tokenizes cards client-side. RevOS runs its own subscription and
   installment billing (`src/lib/billing.ts`, a twice-daily cron). Concepts:
   charges, refunds, subscriptions, installment schedules, auth holds,
   one-time / reusable payment links, save-card links, and "master" links. See
   [`docs/fortis.md`](./docs/fortis.md) and [`docs/payments.md`](./docs/payments.md).
   (LunarPay sat in between until Dec 2026; it bills nothing now and its code is
   gone. The `lunarpay*` columns are history.)
3. **Reporting / revenue share** — `src/lib/reporting.ts` + `src/lib/fees.ts`
   split every real charge between RevOS and the clinic and compute the running
   balance RevOS owes each clinic. See [`docs/reporting.md`](./docs/reporting.md).
4. **InBody** — `src/lib/inbody*.ts` ingest LookinBody webhooks and auto-pair
   scans to customers by normalized phone. See [`docs/inbody.md`](./docs/inbody.md).
5. **Call center** — `src/lib/call-center/` works each clinic's leads (the Dial
   Desk's list and rules, server-side) and places calls through Telnyx (browser
   phone on a parked line, leads bridged in; manual and progressive auto-dial).
   `CALL_AGENT` users see only their clinics. See
   [`docs/call-center.md`](./docs/call-center.md).
6. **Daily flash report** — `src/lib/flash/` and `/flash`: implementors
   (`IMPLEMENTOR`, only the clinics in `FlashAccess`) report each consult
   (Sold / Not sold / NQ / Push, down payment, method, signed RPA) instead of
   the paper form; submitting updates the call center's leads and posts
   numbers (no patient names) to Slack. See
   [`docs/flash-report.md`](./docs/flash-report.md).

## 5. `src/lib/` cheat-sheet (where server logic lives)

| File | Responsibility |
| --- | --- |
| `prisma.ts` | Prisma client singleton. |
| `auth.ts` | NextAuth config; JWT ↔ session shape; impersonation encoding; active clinic + role. |
| `clinic-membership.ts` | One login across clinics: re-checks the active clinic on every request (`refreshClinicScope`), the switcher's clinic list, providers/admins at a clinic (`staffAtClinicWhere`). |
| `roles.ts` | Roles, where each lands, who works in a clinic (`hasClinicWorkspace`), clinic admin powers (`canAdministerClinic`), patient scope, the clinic sidebar and the patient page's parts per role. |
| `session.ts` | Server-component guards: `requireSession` / `requireSuperAdmin` / `requireClinicContext` / `requireClinicAdminContext`. |
| `api-guard.ts` | Route-handler guards: `requireClinicApi` / `requireClinicAdminApi` / `requireSuperAdminApi` / `requireSuperAdminClinicApi`. |
| `route-params.ts` | `requireStringParams` — validates `[id]` path params before Prisma queries. |
| `validators.ts` | Zod email validators. |
| `fortis.ts` / `payments.ts` | Fortis REST client / money in RevOS terms (save a card, charge, hold, capture, void, refund; `PaymentError` kinds). Routes use `payments.ts`. |
| `billing.ts` | RevOS's subscription and installment billing: what's due, `BillingAttempt` (never twice), the retry ladder. |
| `fortis-migration.ts` | Admin → Fortis billing: status by processor, linking saved cards to their Fortis tokens. |
| `payment-scan.ts` | Fortis vs RevOS, both ways, for a date range (read-only). |
| `master-link.ts` | Constants for configurable "master" payment links. |
| `failed-charge.ts` | Records declined charges as `status:"failed"` (never counted as revenue). |
| `notify.ts` | Fire-and-forget outbound webhook on failed payment. |
| `reporting.ts` | Revenue-share economics (`calcFee`, `reverseFee`, per-transaction splits). |
| `payouts/` | What RevOS owes each clinic: payout lines (`rules.ts`: the implementor fee and the Automations tier come off the clinic's due), each patient's commission state (`commission.ts`, the one source runs, payroll, earnings, the API and Reports decide from), the ledger (settled periods are their runs' lines), payout runs, invoices, payroll, the Automations tier, the revenue workbook import. See [`docs/payouts.md`](./docs/payouts.md). |
| `clinic-api/` | The read-only clinic API (`/api/v1/clinic/*`): hashed keys, rate limit, audit, response shapes. |
| `anomalies/` | Checks for Lisa's anomaly queue (`money.ts`). |
| `fees.ts` | Processing-fee constants + `calcFee`. |
| `implementor.ts` | Resolve/create sales implementor by name for attribution. |
| `customer-notes.ts` | Notes-tab feed: decrypt notes, resolve bylines, who may remove one. |
| `leaderboard.ts` | Rank patients by InBody improvement (first scan → latest) for `/clinic/leaderboard`. |
| `default-provider.ts` | A clinic's default provider: auto-assign new patients, catch up existing ones. |
| `inbody.ts` / `inbody-ingest.ts` / `inbody-display.ts` | InBody API client, ingestion, display formatting. |
| `audit.ts` | `logAudit()` — writes `AuditLog` rows; never throws. |
| `call-center/queue.ts` / `outcomes.ts` | The day's call list and what each call result does (pure; Dial Desk port). |
| `call-center/desk-server.ts` | Loads a clinic's day, writes results (encrypted notes), leads list, report. |
| `call-center/dialer.ts` / `telnyx.ts` | Telnyx dialer state machine + webhook handling; REST client + Ed25519 webhook check. |
| `call-center/access.ts` / `rules.ts` / `time.ts` | Call-center guards (incl. directors), per-clinic rules, clinic-local time helpers. |
| `call-center/team.ts` / `team-server.ts` | Team report: monthly goal pace, per-caller totals and coaching notes (pure) / loading it. |
| `call-center/morning-report.ts` | The directors' morning report to Slack (cron). |
| `schedule/` | RevOS 2.0: team schedule and its sheet import, calendar links (ICS), desk bookings sent to the clinic's CRM, clinic notes from CRMs, past-records importers. See [`docs/schedule.md`](./docs/schedule.md). |
| `flash/report.ts` / `lead-sync.ts` | Flash report rules: totals, close ratio, RMR, Slack text, CSV (pure) / what a result does to the call-center lead (pure). |
| `flash/server.ts` / `admin.ts` / `access.ts` | Load a day (pre-filled), autosave, submit (leads + Slack) / the admin view and CSV / guards (`IMPLEMENTOR`, super admin, billing). |
| `call-center/sheet-sync*.ts` | Google Sheet sync: shapes (pure), keys + push/pull (server), the Apps Script text. |
| `texting/` | Premier Wellness texts: the queue and its checks (`send.ts`, `schedule.ts`), wording (`messages.ts`), consent, replies, appointment texts and reminders, offers. See [`docs/texting.md`](./docs/texting.md). |
| `csv.ts` / `format.ts` / `phone.ts` | CSV building, money/date formatting, phone normalization. |

## 6. Conventions & invariants (do not break these)

- **Money is integer cents everywhere** in the DB, the low-level API and
  Fortis. Only user-facing formatting (`formatMoneyCents`) uses dollars.
- **Never store raw card data.** Cards are tokenized by Fortis Elements
  client-side; the server only ever handles the Fortis token id
  (`PaymentMethod.fortisAccountVaultId`), read back from Fortis.
- **The customer-facing 3.9% + $0.39 fee is RevOS revenue** and is added on top
  of the clinic's base price. `reverseFee()` recovers the base for reporting.
- **A period is never charged twice.** Billing writes a `BillingAttempt` before
  Fortis is called; a charge with no answer blocks its period until someone
  checks Fortis. Only `processor = "fortis"` rows are billed. See
  [`docs/fortis.md`](./docs/fortis.md).
- **Recurring charges are identified by the description marker
  `"Subscription renewal"`** (`RENEWAL_DESCRIPTION` in `billing.ts`), and the
  reporting page keys off `/subscription renewal/i`. Don't change this string
  without updating both.
- **Refunds, captures and voids use `Charge.fortisTransactionId`.** A charge
  from before Dec 2026 without one is refunded in the Fortis portal.
- **Webhook handlers return HTTP 200 even on internal error** (deliveries are
  fire-and-forget; we don't want infinite sender retries). Idempotency is done
  with deterministic ids.
- **`/webhooks/inbody` is an alias** — `src/app/webhooks/inbody/route.ts`
  just re-exports `POST` from `src/app/api/webhooks/inbody`. Change the `/api/` copy.
- **Sensitive clinic operations require super admin** even inside a clinic
  context (refunds, delete/merge customer, remove/reassign card, cancel/reschedule
  subscription or schedule, care-credit edits) via `requireSuperAdminClinicApi`.
- **Audit everything sensitive** with `logAudit()`.
- **Call center: every dial is re-checked on the server** (calling hours in
  clinic time, never Sunday, do-not-call, the per-person 24-hour cap, written
  consent for auto-dial, the lead claim). Auto-dial stays progressive (one call
  per agent) so nobody who answers is left on silence. Don't move these checks
  to the browser.

## 7. Setup & common commands

```bash
npm install
cp .env.example .env          # fill in DB, Fortis, InBody, NextAuth secrets
npm run db:push               # sync schema.prisma to the DB (dev)
npm run db:seed               # create the first super admin
npm run dev                   # http://localhost:3000/login
```

| Command | Purpose |
| --- | --- |
| `npm run dev` | Next.js dev server. |
| `npm run build` | `prisma generate && next build`. |
| `npm run start` | Run the production build. |
| `npm run db:push` | Push `schema.prisma` to DB (dev, no migration file). |
| `npm run db:migrate` | Create/apply a migration. |
| `npm run db:seed` | Seed the super admin. |
| `npm run db:studio` | Prisma Studio. |
| `npm run lint` | Next.js lint. |

Full env reference and deploy notes: [`docs/operations.md`](./docs/operations.md).

## 8. Safety notes for agents

- `.env` holds live secrets and is git-ignored — never print, commit, or echo it.
- The former unauthenticated debug endpoints (`/api/health/login-check` and
  the old payment processor's intentions probe) have been **removed**. `/api/health` remains
  as a liveness probe that leaks nothing. Don't reintroduce unauthenticated
  routes that touch the DB or secrets.
- The database is a shared Postgres. Prefer `db:push` against a dev database;
  never run destructive migrations against prod. IDEs must not connect to prod
  (see `FUTURE_SCOPE.md` §9.5).
- When unsure how a subsystem works, read the matching file in [`docs/`](./docs)
  before editing — the docs are kept in sync with the code and cite exact paths.

## Telemetry (required on everything that ships)

Every page, card, button, dialog, email and text records what happens to it, in
`AuditLog`:
- **Views:** call `logPageView(session, "ui.<page>.view", target, metadata)`
  (`src/lib/page-view.ts`) from the page's server component; public pages use
  `logPublicView` (`src/lib/public-view.ts`). One row per page view; prefetches
  are skipped.
- **Taps, opens, errors** that no server route sees: `trackEvent()`
  (`src/components/track.ts`) → `POST /api/events`, whose whitelist must list
  the action. Public pages use `trackPublic` → `/api/public/events`; the call
  center uses `trackCallCenter` → `/api/call-center/events`.
- **Actions** that hit a route are logged by that route (`logAudit`).
- No patient names, phones, notes or message bodies in metadata.
- Read `ui.*` rows with SQL on `AuditLog` (filter by `action`).

