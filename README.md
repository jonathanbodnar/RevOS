# RevOS

A multi-tenant clinic platform with integrated billing (Fortis, with RevOS's own
subscription and installment billing), a revenue-share reporting engine, and an
InBody body-composition integration.

> **Working in this codebase (human or AI agent)?** Start with
> [`AGENTS.md`](./AGENTS.md), then the full context graph under
> [`docs/`](./docs) — architecture diagrams, data model, API reference, and
> subsystem deep dives (payments, reporting, InBody). Those docs are kept in
> sync with the code and are more complete than this quickstart.

For the full feature roadmap (charting, eLearning, internal chat, audit KPIs,
HIPAA/AWS infra), see [`FUTURE_SCOPE.md`](./FUTURE_SCOPE.md).

## What's built

**Super Admin**
- Sign in at `/login`.
- Dashboard of global activity (`/admin`).
- Create clinics with an initial clinic-admin user (`/admin/clinics/new`).
- "Login as clinic" button that scopes the session into any clinic's workspace
  (impersonation is audit-logged).
- Audit log viewer at `/admin/audit`.

**Clinic workspace** (for clinic admins, or super admins impersonating)
- Customer list + create (`/clinic/customers`).
- Customer detail with:
  - Payment methods (add card in-admin via Fortis Elements, or send a
    hosted save-card link to the customer).
  - One-time charges.
  - Refunds (partial or full).
  - Subscriptions (create, cancel).
  - Generate payment links (invoices).
- Global clinic views: charges, subscriptions, payment links.

**Public**
- `/pay/[token]` — customer-facing payment link (pay / subscribe / master).
- `/pay/save-card/[token]` — customer-facing page to add their card.

## Payment architecture

All clinics charge through a **single Fortis merchant account** (Premier
Wellness's; the `FORTIS_*` variables in `.env`). Fortis has no "clinic"
concept, so RevOS:

1. Owns the `Customer → Clinic` mapping in its own database.
2. Tags staff charge descriptions with `[Clinic Name] …` so the merchant's
   transactions are readable per clinic.
3. Keeps payment methods, charges, subscriptions and schedules itself, and
   runs subscription and installment billing with a twice-daily cron
   (`src/lib/billing.ts`).

Raw card data never touches RevOS. The Fortis Elements iframe collects card
details directly to Fortis and returns a token id; RevOS reads the card back
from Fortis and charges by that token. See [`docs/fortis.md`](./docs/fortis.md).
(Before Dec 2026 LunarPay sat between RevOS and Fortis; it bills nothing now.)

## Stack

- Next.js 15 (App Router) + React 18 + TypeScript
- Tailwind CSS
- Prisma ORM → PostgreSQL (Supabase-hosted; pooled URL at runtime, direct URL for migrations)
- NextAuth (credentials / email + password, JWT sessions)
- bcryptjs for password hashing
- Zod for input validation

## Getting started

```bash
# 1. Install deps
npm install

# 2. Create .env (copy from example)
cp .env.example .env
#   Edit: FORTIS_* (use the sandbox locally), NEXTAUTH_SECRET

# 3. Create DB + seed super admin
npm run db:push
npm run db:seed

# 4. Run
npm run dev
# Sign in at http://localhost:3000/login
# Default creds: admin@revos.local / ChangeMe123!
```

## Environment variables

See [`.env.example`](./.env.example) for the full list.

Key settings:

| Var | Purpose |
| --- | --- |
| `DATABASE_URL` | Prisma connection string. Supabase Postgres pooler (port 6543). |
| `NEXTAUTH_SECRET` | JWT signing key. Generate with `openssl rand -base64 32`. |
| `FORTIS_DEVELOPER_ID` / `FORTIS_USER_ID` / `FORTIS_USER_API_KEY` / `FORTIS_LOCATION_ID` | The Fortis account every charge, saved card and refund goes through (server only). |
| `NEXT_PUBLIC_APP_URL` | Public URL for building payment links. |
| `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` | Fortis Elements SDK URL. |
| `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` | Used by `npm run db:seed`. |

## Project layout

```
src/
  app/
    admin/                  Super admin pages
    clinic/                 Clinic workspace (tenant)
    login/                  Sign-in
    pay/                    Public customer-facing payment pages
    api/
      admin/                Clinic create, impersonate start/stop
      clinic/               Customer/charge/subscription/invoice CRUD
      public/save-card/     Customer-driven card-save flow
      auth/                 NextAuth route
  components/               Shared UI primitives (AppShell, copy-button, etc.)
  lib/
    payments.ts / fortis.ts Money in RevOS terms / the Fortis REST client
    billing.ts              RevOS's subscription and installment billing
    auth.ts                 NextAuth config + impersonation JWT handling
    session.ts              requireSession / requireSuperAdmin / requireClinicContext
    api-guard.ts            requireClinicApi() for route handlers
    prisma.ts               Prisma singleton
    audit.ts                Audit log writer
    format.ts               Money / date helpers
prisma/
  schema.prisma             DB schema (Clinic, User, Customer, …)
  seed.ts                   Creates the first super admin
```

## Scripts

- `npm run dev` — start Next.js in dev mode.
- `npm run build` — production build (also runs `prisma generate`).
- `npm run start` — run the production build.
- `npm run db:push` — sync `schema.prisma` to the DB (dev only).
- `npm run db:migrate` — create/apply migrations.
- `npm run db:seed` — create the initial super admin.
- `npm run db:studio` — open Prisma Studio.

## Production checklist

Before going live, consult [`FUTURE_SCOPE.md`](./FUTURE_SCOPE.md) — especially
the HIPAA + AWS sections. At minimum:

1. Switch `DATABASE_URL` to a managed Postgres (RDS) and enable encryption
   at rest.
2. Generate a strong `NEXTAUTH_SECRET`.
3. Add rate-limits on public `/api/public/*` endpoints.
4. Set up structured audit log export (CloudTrail / Datadog).
5. Decide HIPAA posture (BAA with AWS; no PHI in charge descriptions sent to
   Fortis).
