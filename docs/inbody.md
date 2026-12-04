# InBody Integration

RevOS ingests body-composition scans from **LookinBody Web** (the InBody cloud)
and auto-pairs each scan to a RevOS `Customer` by phone number.

Core files: `src/lib/inbody.ts`, `src/lib/inbody-ingest.ts`,
`src/lib/inbody-display.ts`, `src/app/api/webhooks/inbody/route.ts`,
`src/app/api/admin/inbody/*`, `src/app/admin/inbody/*`. Model: `InBodyTest`.

## Data flow

```mermaid
sequenceDiagram
    participant DEV as InBody device
    participant LB as LookinBody Web
    participant RV as RevOS /api/webhooks/inbody
    participant API as InBody Web API
    participant DB as Prisma

    DEV->>LB: scan uploaded
    LB->>RV: POST notification (Account, phone, TestDatetimes, ...)
    RV->>RV: verify secret + Account; normalize phone (last 10)
    RV->>API: fetch full results by phone (UserToken) + datetimes
    API-->>RV: body-composition metrics
    RV->>DB: find customer by normalized phone → auto/ambiguous/unmatched
    RV->>DB: upsert InBodyTest on dedupeKey (idempotent)
    RV-->>LB: 200 {success, matched}
```

## Ingestion (`inbody-ingest.ts`)

`ingestInBodyNotification(payload)`:
1. Extract `Account`, `EquipSerial`, `Equip`, `Type`, `UserID`, `TelHP` (phone),
   `TestDatetimes`, `IsTempData`.
2. `phoneNormalized = normalizePhone(TelHP)` (last-10-digit form).
3. `dedupeKey = account:equipSerial:inbodyUserId:rawDatetimes`.
4. **Auto-pair by phone** via SQL `right(regexp_replace(phone,'\D','','g'),10)`:
   - exactly **1** match → `matchStatus="auto"` (sets `customerId` + `clinicId`);
   - **>1** → `"ambiguous"` (not linked, flagged for manual mapping);
   - **0** → `"unmatched"`.
5. If configured, fetch metrics (`fetchInBodyResults`); also normalize any inline
   webhook metrics as a fallback. Sets `resultStatus` to `fetched` /
   `matched_no_data` / `error` / `pending` accordingly.
6. **`upsert` on `dedupeKey`** — idempotent; re-delivery refreshes metrics but
   never clobbers a **manual** customer mapping or previously fetched metrics
   when a later API request fails.

Other functions:
- `refetchInBodyTest(id)` — re-attempts auto-pair only if still unmatched; refetches metrics.
- `syncInBodyMeasurementsForDate(date?)` — pulls a day's measurements via
  `GetTodayMeasurements` and pipes each through the ingest path.
- `backfillInBodyTests(limit?)` — re-fetches historical rows that still lack
  metrics and re-runs eligible phone auto-matching.

## API client (`inbody.ts`)

- Config: `INBODY_API_BASE` (default `https://apiusa.lookinbody.com`),
  `INBODY_API_KEY`, `INBODY_ACCOUNT`. `inbodyConfigured()`/`inbodyCanFetch()`
  require both values.
- Auth headers on every call: `Account`, `API-KEY`. **Server-only** (holds the key).
- Endpoints wrapped: `/user/test` (connection test),
  `/inbody/GetDateTimes|GetDatetimesByID`, `/inbody/GetTodayMeasurements`,
  `/inbody/GetFullInBodyData(ByID)` + `/inbody/GetInBodyData(ByID)` (called in
  parallel and merged for max field coverage).
- `normalizeInBodyResult` maps many field-name aliases (case/format-insensitive)
  into `InBodyMetrics`: 7 core (`weightKg`, `totalBodyWaterKg`, `dryLeanMassKg`,
  `skeletalMuscleMassKg`, `bodyFatMassKg`, `bmi`, `percentBodyFat`) + 10
  segmental-lean (5 segments × kg + %) + `visceralFatLevel` (the unitless
  1–20 score on the result sheet, from `VFL` / `VFL(VisceralFatLevel)`; never
  Visceral Fat Area, `VFA`, which is cm²).
- New metrics reach old scans through Admin → InBody → **Re-map stored
  results** (`renormalizeStoredInBodyResults`, no API calls). Its summary
  counts the scans that got a visceral fat level and lists the visceral-looking
  field names it saw (names only), so a mapping miss shows the right name.
- Datetime helpers: `parseTestDatetimes("yyyyMMddHHmmss")` ↔ `formatTestDatetimes`.

## Webhook receiver (`api/webhooks/inbody/route.ts`)

- Node runtime, force-dynamic.
- **Verify (fail-closed)**: `INBODY_WEBHOOK_SECRET` is **required** — when unset
  every delivery is rejected with 503 and dropped. When set, some incoming
  header value must equal it (else 401) — add a custom header with that value in
  LookinBody's webhook setup. If `INBODY_ACCOUNT` is set, payload `Account`
  must match (case-insensitive, else 401).
- Parses JSON or form-encoded bodies; calls `ingestInBodyNotification`; returns
  200 `{success, id, matched}` (LookinBody requires a 200 body to save the
  webhook during its "Sent Test").
- `src/app/webhooks/inbody/route.ts` is a thin alias re-exporting `POST`.

## Admin routes (`api/admin/inbody/*`, guard `requireSuperAdminApi`)

| Route | Purpose |
| --- | --- |
| `POST connection-test` | Verify InBody credentials (`/user/test`). |
| `POST sync-today {date?}` | Pull a day's measurements (needs elevated InBody permissions). |
| `POST backfill {limit?}` | Re-fetch historical rows without metrics (1–500, default 200). |
| `POST tests/[id]/map {customerId}` | Map (or unmap with null) a test to a customer → `matchStatus="manual"`. |
| `POST tests/[id]/refetch` | Re-fetch a test's results. |

## Admin UI (`src/app/admin/inbody/*`)

`page.tsx` lists up to 200 tests (optional `?filter=unmatched`), shows counts +
API-key status, and computes the webhook URL. `inbody-client.tsx` renders the
webhook-setup card (copyable URL), connection test, "pull today", historical
backfill, and a test table with details (via `inbody-display.ts` formatters),
map/unmap, and refetch. Manual customer search normalizes formatted phone
numbers before matching.

## Leaderboard

`/clinic/leaderboard` (clinic admins) ranks a clinic's patients by how much a
measure improved from their **first scan to their latest** — the same "since
first test" reading as the profile's InBody trend chart. Measures: weight lost
(lbs), % of starting weight lost, fat mass lost, body-fat-% drop, and muscle
(SMM) gained. Ranking lives in `src/lib/leaderboard.ts`
(`rankImprovements`, unit-tested):

- Needs ≥2 dated scans carrying the measure; dismissed scans are ignored.
- Only patients whose latest reading is better make the board; a change that
  rounds to 0.0 doesn't count.
- Masses convert kg → lbs before any arithmetic; ties (at the one-decimal
  precision shown) share a rank.
- Active patients by default; `?showInactive=1` includes inactive ones.

Each name links to the patient's profile on the InBody tab
(`?tab=inbody`). Note the profile's trend chart only plots the newest 20 scans,
so for a patient with more than 20 its "since first test" figure starts later
than the leaderboard's.

## Status fields (`InBodyTest`)

- `resultStatus`: `pending` | `fetched` | `matched_no_data` | `unmatched` | `error`.
- `matchStatus`: `unmatched` | `auto` | `manual` | `ambiguous`.

## Data-access status

InBody approved the account's data-API access on 2026-07-14. Production must
have both `INBODY_API_KEY` and `INBODY_ACCOUNT`; after deployment, run
**Backfill existing tests** to populate scans received before approval.

**The API is IP-allowlisted per account** (diagnosed 2026-08-04, ticket
#144939): LookinBody's setup requires registering the calling server's IP in
their portal (apiusa.lookinbody.com → SETUP), and unregistered callers get a
generic `401 "You do not have permission to access this service"` on every
endpoint regardless of credentials. The production Railway service therefore
needs **Static Outbound IPs** enabled (service Settings → Networking), and that
IP registered in the LookinBody portal — otherwise Railway's rotating egress
IPs will break the integration even after it works once. The current API key is
displayed on the same portal page ("Resubmit"/"Get a New Key" rotates it —
update `INBODY_API_KEY` if pressed). Also mind the API's 500 calls/day/endpoint
cap (each test fetch hits 2 endpoints; exceeding returns 401 until the next
day).
