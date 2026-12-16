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
| `LUNARPAY_BASE_URL` | LunarPay API base (`https://app.lunarpay.com`). |
| `LUNARPAY_SECRET_KEY` | Server-side LunarPay key (`lp_sk_…`). |
| `LUNARPAY_PUBLISHABLE_KEY` | Client-side key (`lp_pk_…`) for tokenization intentions. |
| `LUNARPAY_WEBHOOK_SECRET` | Verify inbound LunarPay webhook HMAC (optional). |
| `SLACK_BOT_TOKEN` + `SLACK_ALERT_CHANNEL` | Failed-payment alert posted to Slack by a Slack app's bot (xoxb- token with `chat:write`; add the bot to the channel). Takes precedence over the webhook URL. |
| `FAILED_PAYMENT_WEBHOOK_URL` | Outbound webhook on payment failure (e.g. Zapier, optional). |
| `INBODY_API_KEY` | LookinBody Web API key. |
| `INBODY_ACCOUNT` | LookinBody account name (e.g. `revosinbody2`). |
| `INBODY_API_BASE` | InBody Web API base (`https://apiusa.lookinbody.com`). |
| `INBODY_WEBHOOK_SECRET` | Verify inbound InBody webhook header. **Required** — the webhook route fails closed (503, deliveries dropped) when unset. |
| `NEXT_PUBLIC_APP_URL` | Public URL for checkout redirects + payment links. |
| `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` | Fortis Elements JS SDK URL. |
| `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` | Seed credentials. |
| `CRON_SECRET` | Bearer token required by the reconciliation cron (route is disabled if unset). |
| `TELNYX_API_KEY` | Telnyx v2 API key for the call center and texting (Mission Control → API Keys). Use a different key in Dev and production. Without it the desk logs calls only and texts fail. |
| `TELNYX_PUBLIC_KEY` | Telnyx account public key (Mission Control → Keys & Credentials). **Required** for `/api/webhooks/telnyx` (call events, text delivery reports and replies, including STOP), which fails closed (503) without it. |
| `FLASH_REPORT_SLACK_WEBHOOK_URL` | Slack incoming webhook (e.g. #daily-flash-consults) for submitted daily flash reports. Unset = no post; reports are still at `/admin/flash-reports`. Carries counts, clinic and implementor names only, never patients. |
| `CALL_CENTER_REPORT_SLACK_WEBHOOK_URL` | Slack incoming webhook for the call center's morning report (one channel). Unset = no post; the report is still on `/call-center/team`. It carries counts and caller names only. |
| `MINDBODY_API_KEY` / `MINDBODY_SOURCE_NAME` / `MINDBODY_SOURCE_PASSWORD` | RevOS's Mindbody developer account, for the clinic CRM connector. Unset = the Mindbody card says it isn't available yet. Read the 48-hour caching clause in [`call-center-import.md`](./call-center-import.md) before setting these. |

`.env` is git-ignored. Never print, commit, or echo it.

## Scheduled jobs

The app runs on **Railway**, which ignores `vercel.json` crons (that file is
legacy). The nightly reconciliation is scheduled by GitHub Actions —
`.github/workflows/reconcile-cron.yml` calls
`GET https://revosportal.com/api/cron/reconcile-subscriptions` at 08:00 UTC
using the `CRON_SECRET` repository secret (must match the Railway env var).

The route requires `Authorization: Bearer $CRON_SECRET`; if `CRON_SECRET` is
unset it returns 503 (disabled) rather than exposing an unauthenticated write.
See [`payments.md`](./payments.md#reconciliation) for what it does.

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
- Register webhook endpoints in LunarPay and LookinBody pointing at
  `/api/webhooks/lunarpay` and `/api/webhooks/inbody` (or the `/webhooks/*`
  aliases).
- Telnyx webhooks are registered by RevOS itself: Call center → Phone setup →
  **Set up Telnyx** points them at `${NEXT_PUBLIC_APP_URL}/api/webhooks/telnyx`.
  Run it once per environment (Dev and production use separate Telnyx objects
  only if they use separate keys).

## Security caveats (address before production)

- The unauthenticated `/api/health/login-check` and
  `/api/debug/lunarpay-intentions` debug endpoints have been removed; keep them
  removed.
- Rotate `NEXTAUTH_SECRET`, `SUPER_ADMIN_PASSWORD`, and all API keys away from
  the example values.
- Set `LUNARPAY_WEBHOOK_SECRET` and `INBODY_WEBHOOK_SECRET` so inbound webhooks
  are verified.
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
| Recurring charges missing from reports | Lost LunarPay webhook; run reconciliation (`/api/admin/lunarpay/reconcile-subscriptions` or wait for cron). |
| InBody scans show no metrics | Confirm both InBody env vars, run the connection test, then run **Backfill existing tests** and inspect the per-test fetch error. |
| Card add fails silently | Check `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` and the publishable key on the intention. |
| Cron returns 503 | `CRON_SECRET` not set. |
