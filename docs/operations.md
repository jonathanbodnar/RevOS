# Operations

Setup, environment, scheduled jobs, deploy, and security caveats.

## Local setup

```bash
npm install
cp .env.example .env          # fill in secrets (see below)
npm run db:push               # sync schema.prisma → DB (dev)
npm run db:seed               # create the first super admin
npm run dev                   # http://localhost:3000/login
```

Default seeded credentials come from `SUPER_ADMIN_EMAIL` /
`SUPER_ADMIN_PASSWORD` (default `admin@revos.local` / `ChangeMe123!`).

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Next.js dev server. |
| `npm run build` | `prisma generate && next build`. |
| `npm run start` | Run the production build (`-p $PORT`). |
| `npm run db:push` | Push schema to DB, no migration file (dev). |
| `npm run db:migrate` | Create/apply a migration (uses `DIRECT_URL`). |
| `npm run db:seed` | Seed super admin (`tsx prisma/seed.ts`). |
| `npm run db:studio` | Prisma Studio. |
| `npm run lint` | Next.js lint. |
| `npm test` | Unit and security regression tests; route tests use isolated database/payment stubs. |
| `node scripts/e2e-smoke.mjs` | End-to-end smoke script. |

## Environment variables (`.env.example`)

| Var | Purpose |
| --- | --- |
| `DATABASE_URL` | Runtime Postgres (Supabase pooler, port 6543, `pgbouncer=true`). |
| `DIRECT_URL` | Direct Postgres (port 5432) for Prisma migrations. |
| `NEXTAUTH_URL` | Base URL for NextAuth. |
| `NEXTAUTH_SECRET` | JWT signing key (`openssl rand -base64 32`). |
| `FORTIS_DEVELOPER_ID` / `FORTIS_USER_ID` / `FORTIS_USER_API_KEY` / `FORTIS_LOCATION_ID` | Premier Wellness's Fortis account: every charge, saved card and refund ([`fortis.md`](./fortis.md#environment)). `FORTIS_PRODUCT_TRANSACTION_ID` and `FORTIS_BASE_URL` are optional. |
| `NEXT_PUBLIC_FORTIS_ENVIRONMENT` | `production` or `sandbox`: the Fortis Elements environment for the card form. |
| `SLACK_BOT_TOKEN` + `SLACK_ALERT_CHANNEL` | Failed-payment alert posted to Slack by a Slack app's bot (xoxb- token with `chat:write`; add the bot to the channel). Takes precedence over the webhook URL. |
| `FAILED_PAYMENT_WEBHOOK_URL` | Outbound webhook on payment failure (e.g. Zapier, optional). |
| `INBODY_API_KEY` | LookinBody Web API key. |
| `INBODY_ACCOUNT` | LookinBody account name (e.g. `revosinbody2`). |
| `INBODY_API_BASE` | InBody Web API base (`https://apiusa.lookinbody.com`). |
| `INBODY_WEBHOOK_SECRET` | Verify inbound InBody webhook header. **Required** — the webhook route fails closed (503, deliveries dropped) when unset. |
| `NEXT_PUBLIC_APP_URL` | Public URL for checkout redirects + payment links. |
| `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` | Fortis Elements JS SDK URL. |
| `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` | Seed credentials. |
| `CRON_SECRET` | Bearer token required by every `/api/cron/*` route (billing, KPIs, retention, texting, reports); each is disabled (503) if unset. |
| `TELNYX_API_KEY` | Telnyx v2 API key for the call center and texting (Mission Control → API Keys). Use a different key in Dev and production. Without it the desk logs calls only and texts fail. |
| `TELNYX_PUBLIC_KEY` | Telnyx account public key (Mission Control → Keys & Credentials). **Required** for `/api/webhooks/telnyx` (call events, text delivery reports and replies, including STOP), which fails closed (503) without it. |
| `FLASH_REPORT_SLACK_WEBHOOK_URL` | Slack incoming webhook (e.g. #daily-flash-consults) for submitted daily flash reports. Unset = no post; reports are still at `/admin/flash-reports`. Carries counts, clinic and implementor names only, never patients. |
| `CALL_CENTER_REPORT_SLACK_WEBHOOK_URL` | Slack incoming webhook for the call center's morning report (one channel). Unset = no post; the report is still on `/call-center/team`. It carries counts and caller names only. |
| `MINDBODY_API_KEY` / `MINDBODY_SOURCE_NAME` / `MINDBODY_SOURCE_PASSWORD` | RevOS's Mindbody developer account, for the clinic CRM connector. Unset = the Mindbody card says it isn't available yet. Read the 48-hour caching clause in [`call-center-import.md`](./call-center-import.md) before setting these. |

`.env` is git-ignored. Never print, commit, or echo it.

## Scheduled jobs

The app runs on **Railway**, which doesn't run crons, so GitHub Actions is the
scheduler. Each workflow calls a `/api/cron/*` route with the `CRON_SECRET`
repository secret (must match the Railway env var). The routes require
`Authorization: Bearer $CRON_SECRET`; if `CRON_SECRET` is unset they return 503
(disabled) rather than exposing an unauthenticated write.

Billing runs from `.github/workflows/billing-cron.yml` at 02:00 and 15:00 UTC
(`GET /api/cron/billing`): RevOS charges the subscription periods and
installments that are due through Fortis ([`fortis.md`](./fortis.md#billing-rules-srclibbillingts)).

`.github/workflows/nightly-cron.yml` runs at 08:00 UTC: KPI evaluation
(`/api/cron/evaluate-kpis`) and the data retention purge (`/api/cron/retention`).

The call center's morning report runs from
`.github/workflows/call-center-morning-report.yml` at 12:00 UTC every day with
the same secret; the endpoint itself skips days off and days already sent
([`call-center.md`](./call-center.md#morning-report)).

Appointment reminder texts and the text queue run from
`.github/workflows/sms-reminders.yml` every 15 minutes
(`GET /api/cron/sms-reminders`, same secret). The endpoint does nothing while
texting is off (Call center → Texting). No new env vars: texting uses
`TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `NEXT_PUBLIC_APP_URL` (for its webhook)
and `FIELD_ENCRYPTION_KEY` (text bodies are encrypted). See
[`texting.md`](./texting.md).

## Deploy (Railway)

- Project `ample-solace`: `production` env deploys branch `main` and serves
  revosportal.com; `Dev` deploys branch `dev` and serves dev.revosportal.com.
- `next build` runs `prisma generate` first (see `package.json`).
- Set all env vars in the Railway environment. Use the Supabase **pooler**
  URL for `DATABASE_URL`.
- Register the LookinBody webhook at `/api/webhooks/inbody` (or the
  `/webhooks/inbody` alias). Payments need no inbound webhook: RevOS makes
  every charge itself and reads the answer.
- Telnyx webhooks are registered by RevOS itself: Call center → Phone setup →
  **Set up Telnyx** points them at `${NEXT_PUBLIC_APP_URL}/api/webhooks/telnyx`.
  Run it once per environment (Dev and production use separate Telnyx objects
  only if they use separate keys).

## Security caveats (address before production)

- The unauthenticated `/api/health/login-check` and the old payment
  processor's intentions debug endpoint have been removed; keep them removed.
- Rotate `NEXTAUTH_SECRET`, `SUPER_ADMIN_PASSWORD`, and all API keys away from
  the example values.
- Set `INBODY_WEBHOOK_SECRET` and `TELNYX_PUBLIC_KEY` so inbound webhooks are
  verified.
- Tenant scoping is enforced in app code, not Postgres RLS — see
  `FUTURE_SCOPE.md` §8/§9 for the HIPAA/RLS hardening roadmap.
- Admin `/api/admin/*` routes use inline super-admin checks; prefer the
  `requireSuperAdminApi` helper for new routes for consistency.

See [September 2026 security review](./security-review-2026-09.md) for the
dependency fixes, query-validation and training-rendering changes, and the
remaining scanner dispositions/support-lifecycle follow-up.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Recurring charges missing from reports | Check the Billing workflow's last run and Admin → Fortis billing (charges that got no answer block their period until resolved); "Scan for unmatched payments" compares Fortis with RevOS. |
| A refund says the charge has no Fortis transaction | A charge from before Dec 2026 the Fortis id backfill couldn't fill; refund it in the Fortis portal ([`fortis.md`](./fortis.md#the-fortis-id-backfill)). |
| InBody scans show no metrics | Confirm both InBody env vars, run the connection test, then run **Backfill existing tests** and inspect the per-test fetch error. |
| Card add fails silently | Check `NEXT_PUBLIC_FORTIS_ELEMENTS_URL`, `NEXT_PUBLIC_FORTIS_ENVIRONMENT` and the `FORTIS_*` credentials (the card form's token comes from Fortis). |
| Cron returns 503 | `CRON_SECRET` not set. |
