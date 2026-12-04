# Auth & Tenancy

RevOS uses NextAuth with a Credentials provider and **JWT sessions** (no DB
session store). Passwords are bcrypt-hashed. Multi-tenancy and the super-admin
"impersonation" feature are both encoded in the JWT/session.

Files: `src/lib/auth.ts`, `src/lib/session.ts`, `src/lib/api-guard.ts`,
`src/lib/clinic-membership.ts`, `src/app/api/auth/[...nextauth]/route.ts`,
`src/app/login/*`.

## Roles

Prisma enum `Role`:

- **`SUPER_ADMIN`** — RevOS staff. Global access. Can create clinics, view all
  data, run reports, and *impersonate* any clinic. Seeded by `prisma/seed.ts`.
- **`CLINIC_ADMIN`** — belongs to a home `Clinic` (`user.clinicId`). Scoped to
  that clinic's workspace, plus any clinics they also work at (below).
- **`PROVIDER`** — a home clinic, only their assigned patients there
  (`src/lib/roles.ts`), plus any clinics they also work at (below).
- **`BILLING_DEPT`** — cross-clinic reporting and payouts in `/admin`.
- **`CALL_AGENT`** — the call center. No `clinicId`; works the clinics listed in
  `CallCenterAccess` at `/call-center` and nothing else. See
  [`call-center.md`](./call-center.md).
- **`IMPLEMENTOR`** — sales staff who run consults. No `clinicId`; fills in the
  daily flash report at `/flash` for the clinics in `FlashAccess` and nothing
  else. `User.implementorId` ties the login to its `Implementor` record. See
  [`flash-report.md`](./flash-report.md).

Where each role lands after sign-in: `homePathFor()` in `src/lib/roles.ts`
(super admin and billing → `/admin`, call center → `/call-center`,
implementors → `/flash`, others → `/clinic`). `requireClinicContext` sends roles without a clinic to their own home
instead of `/login` (which looped).

## One login across clinics

A clinic admin or provider who works at several clinics (Amber, a provider at
several clinics; ops staff who manage several) has ONE login, with a role per
clinic. Code: `src/lib/clinic-membership.ts`.

- **Home clinic.** `User.clinicId` + `User.role` stay the person's home clinic
  and role. Home counts as a membership without a row.
- **Other clinics.** One `ClinicMembership` row per extra clinic
  (`@@id([userId, clinicId])`), with the role there: `CLINIC_ADMIN` or
  `PROVIDER` only (the admin route and a CHECK constraint enforce it). Super
  admins, billing, the call center and implementors never have rows; they
  reach clinics through impersonation, `CallCenterAccess` and `FlashAccess`.
- **Active clinic.** The session acts in one clinic at a time. The JWT carries
  `activeClinicId` + `activeRole`; the session callback turns them into
  `effectiveClinicId` and `role`/`originalRole`, so **every guard reads the role
  at the active clinic**: someone who is an admin at Alpha and a provider at
  Beta gets the admin pages at Alpha and provider scoping at Beta.
- **Switching.** People with more than one clinic get a clinic switcher in
  the sidebar (`src/components/clinic-switcher.tsx`, rendered by the `/clinic`
  layout). Picking a clinic calls NextAuth `update({ clinicId })`. The JWT
  callback treats that as a request only: `refreshClinicScope` checks the
  membership in the database; a clinic they don't work at (or a malformed id)
  is ignored and logged as `clinic_membership.switch_denied`, and the token
  stays where it was. A granted switch is logged as `clinic_membership.switch`
  (`metadata.from/to/fromRole/toRole`), and the page goes to `/clinic`.
- **Re-checked on every request.** The JWT callback runs on every session
  read (each `getServerSession`, and `/api/auth/session`), and for clinic
  admins and providers it re-reads `User.clinicId`/`role` and the active
  membership. Removing a membership, changing the role at a clinic, or moving
  someone's home clinic applies on their next request; if their active
  membership is gone they land back at home. If the database can't be read
  the token falls back to the home clinic it carries (fail closed). Cost: one
  or two indexed lookups per session read, for these two roles only.
- **Last clinic.** A granted switch writes `User.lastClinicId`; sign-in starts
  there while they still work there (checked the same way), else at home.
- **Managing it.** Super admins set a person's clinics in Admin → Users
  ("Edit clinics" in the Clinic column): the home clinic and role, and "Also
  works at" clinics with a role at each (`PUT /api/admin/users/[id]/clinics`).
  Moving someone's home clinic needs an explicit choice to keep or drop the
  old one. Audit rows: `clinic_membership.add` / `.remove` / `.role_set`
  (`metadata.home` for the home role) and `user.home_clinic.set`, each under
  the clinic it affects. Provider assignments at a clinic are kept when a
  membership is removed; they grant nothing without the membership.
- **Shared logins in a clinic's Team page.** `/clinic/team` lists clinic
  admins who work there from another clinic too, marked "Managed by RevOS".
  A clinic admin can't edit or remove a login that also works at other
  clinics (`/api/clinic/team/[id]` returns 403): a password reset there would
  reach those clinics.
- **Providers at a clinic** (customer provider picker, assignment check,
  default provider) include provider memberships: `staffAtClinicWhere` and
  `isUsableDefault`.

## Session shape

`auth.ts` augments the NextAuth `Session.user`:

| Field | Meaning |
| --- | --- |
| `id`, `email`, `name` | Identity. |
| `role` | Same as `originalRole`. |
| `clinicId` | The user's *home* clinic (null for super admin). |
| `homeRole` | The stored `User.role` (the role at the home clinic). |
| `effectiveClinicId` | The clinic currently in scope — the active clinic (home, or one they also work at), or the impersonated clinic for a super admin. **This is what route logic scopes by.** |
| `impersonating` | `true` when a super admin has an active impersonation. |
| `originalRole` | The role used for privilege checks: `SUPER_ADMIN` for a super admin (so impersonation never drops privileges); for a clinic admin or provider, their role **at the active clinic**. |

### Impersonation encoding

The JWT stores `impersonatingClinicId`. A super admin starts impersonation by
calling `POST /api/admin/impersonate/start`, which (with client-side
`session.update({ impersonatingClinicId })`) sets that field; the `session`
callback then computes `effectiveClinicId = impersonatingClinicId`. Stopping
(`/api/admin/impersonate/stop`) clears it. Both are audit-logged.

```mermaid
stateDiagram-v2
    [*] --> SuperAdmin
    SuperAdmin --> Impersonating: POST /impersonate/start (audit)
    Impersonating --> SuperAdmin: POST /impersonate/stop (audit)
    note right of Impersonating
      effectiveClinicId = target clinic
      originalRole stays SUPER_ADMIN
      => behaves like clinic admin,
         retains super-admin privileges
    end note
```

## Guards

### Server components (`src/lib/session.ts`) — redirect on failure

| Guard | Behavior |
| --- | --- |
| `getSession()` | Raw session (may be null). |
| `requireSession()` | Redirects to `/login` if unauthenticated. |
| `requireSuperAdmin()` | Requires `originalRole === "SUPER_ADMIN"`, else redirect `/`. Used by `/admin` layout. |
| `requireClinicContext()` | Requires an `effectiveClinicId`; returns `{session, clinicId}` (the active clinic). Super admin with no impersonation → redirect `/admin`. Used by `/clinic` layout. |
| `requireClinicAdminContext()` | `requireClinicContext` minus providers (role at the active clinic) → redirect `/clinic`. Billing/admin pages inside a clinic. |
| `isSuperAdmin(session)` | Boolean helper. |

### Route handlers (`src/lib/api-guard.ts`) — return a `NextResponse` on failure

Each returns either `{ error: NextResponse }` (caller short-circuits) or the
resolved context.

| Guard | Requires | Returns |
| --- | --- | --- |
| `requireClinicApi()` | Auth + an `effectiveClinicId`. | `{session, clinicId}` \| 401/400. |
| `requireClinicAdminApi()` | `requireClinicApi` minus providers (role at the active clinic). Team, clinic logo, clinic-wide payment links. | `{session, clinicId}` \| 401/400/403. |
| `requireSuperAdminApi()` | Auth + `originalRole === SUPER_ADMIN`. | `{session}` \| 401/403. |
| `requireSuperAdminClinicApi()` | Clinic context **and** super admin. | `{session, clinicId}` \| 401/403. Used for sensitive clinic ops. |

Usage pattern in a handler:

```ts
const guard = await requireClinicApi();
if ("error" in guard) return guard.error;
const { session, clinicId } = guard;
```

> **Consistency note:** most `/api/admin/*` routes enforce super admin with an
> **inline** `getSession()` + `originalRole === "SUPER_ADMIN"` check rather than
> the `requireSuperAdminApi` helper. Same effect, different style. Prefer the
> helper for new code.

## What requires super admin (even inside a clinic)

These clinic-workspace operations use `requireSuperAdminClinicApi` (a clinic
admin cannot do them; only a super admin, possibly while impersonating):

- Refund a charge
- Delete or merge a customer
- Remove or reassign a payment method
- Cancel or reschedule a subscription or payment schedule
- Create/edit care credits

See the guard column in [`api-reference.md`](./api-reference.md) for the precise
per-route mapping.

## Path-param safety

`requireStringParams` (`src/lib/route-params.ts`) validates `[id]`-style params
are non-empty strings before they reach Prisma — defense against
operator-injection style inputs. Use it in every dynamic route handler.
