# Data Model

Source of truth: [`prisma/schema.prisma`](../prisma/schema.prisma). Database is
PostgreSQL. **All monetary fields are integer cents** (`amountCents`,
`*Cents`). Ids are `cuid()` strings unless noted.

## Entity-relationship diagram

```mermaid
erDiagram
    Clinic ||--o{ User : "employs"
    User ||--o{ ClinicMembership : "also works at"
    Clinic ||--o{ ClinicMembership : ""
    Clinic ||--o{ Customer : "owns"
    Clinic ||--o{ Charge : ""
    Clinic ||--o{ Subscription : ""
    Clinic ||--o{ PaymentSchedule : ""
    Clinic ||--o{ CheckoutSession : ""
    Clinic ||--o{ AuditLog : ""
    Clinic ||--o{ AdvancedCost : ""
    Clinic ||--o{ CareCredit : ""
    Clinic ||--o{ ClinicPayout : ""
    Clinic ||--o{ InBodyTest : ""

    Implementor ||--o{ Customer : "attributed to"

    Customer ||--o{ PaymentMethod : "has"
    Customer ||--o{ Charge : ""
    Customer ||--o{ Subscription : ""
    Customer ||--o{ PaymentSchedule : ""
    Customer ||--o{ CheckoutSession : ""
    Customer ||--o{ CareCredit : ""
    Customer ||--o{ AdvancedCost : ""
    Customer ||--o{ InBodyTest : ""
    Customer ||--o{ ChartWeek : ""
    Customer ||--o{ CustomerNote : ""

    PaymentMethod ||--o{ Charge : "funds"
    PaymentMethod ||--o{ Subscription : "funds"
    PaymentMethod ||--o{ PaymentSchedule : "funds"

    CheckoutSession ||--o{ Charge : "spawns (reusable link)"
    CheckoutSession ||--o{ Subscription : "spawns (reusable link)"
```

## Models

### Identity & tenancy

| Model | Purpose | Notable fields |
| --- | --- | --- |
| `User` | Login accounts. | `role` (see `Role` below), `passwordHash`, `clinicId?`, `isActive`. `email` unique. For a clinic admin or provider, `clinicId` + `role` are the HOME clinic and role; `lastClinicId?` is the clinic they last switched to (sign-in starts there while they still work there; no FK). |
| `ClinicMembership` | A clinic a `CLINIC_ADMIN`, `PROVIDER` or `FRONT_DESK` also works at, besides home: one login across clinics. | `@@id([userId, clinicId])`, `role` (`CLINIC_ADMIN`\|`PROVIDER`\|`FRONT_DESK` only; CHECK constraint), `createdAt`, `createdById?` (the super admin). Cascades with the user and the clinic. See [`auth-and-tenancy.md`](./auth-and-tenancy.md#one-login-across-clinics). |
| `Clinic` | A tenant. | `slug` unique; contact fields; `isActive`; **revenue-share config** `revosDownPaymentSharePct` (def 50), `implementorFeeCents` (def 14000), `revosRecurringShareCents` (def 7500); `defaultProviderId?` → the `PROVIDER` every new patient is assigned to (`src/lib/default-provider.ts`). |
| `Implementor` | Sales rep for attribution. | `name`, `commissionCents` (def 14000), `isActive`. |
| `Customer` | A patient; belongs to one clinic (nullable to survive clinic delete). | `lunarpayCustomerId?` (history: the old processor's id, before Dec 2026), name/contact, `isActive` (soft-inactive), `implementorId?`, `paymentNotes?`. Indexed on clinicId, email, phone, implementorId. |

`Role` is a Prisma enum: `SUPER_ADMIN`, `CLINIC_ADMIN`, `PROVIDER`,
`BILLING_DEPT`, `CALL_AGENT`, `IMPLEMENTOR`, `FRONT_DESK` (see [`auth-and-tenancy.md`](./auth-and-tenancy.md)).
`User.implementorId` links an `IMPLEMENTOR` login to its `Implementor`
(commission) record.

### Payments (RevOS's own records; Fortis moves the money)

The `lunarpay*` columns hold LunarPay's ids for rows from before Dec 2026, when
LunarPay sat between RevOS and Fortis. They're history: nothing reads them
except `Charge.lunarpayChargeId`, which also keys synthetic rows. See
[`payments.md`](./payments.md#history-lunarpay-before-dec-2026).

| Model | Purpose | Notable fields |
| --- | --- | --- |
| `PaymentMethod` | Saved card/ACH (no raw card data). | `fortisAccountVaultId` unique (the Fortis token every charge uses); history: `lunarpayPaymentMethodId` unique, `lunarpayCustomerId?`; `sourceType` (`cc`\|`ach`), `lastDigits`, `expMonth/Year`, `isDefault`, `isActive`. |
| `Charge` | One debit (or auth hold). | `fortisTransactionId?` unique (refunds, captures and voids use it); `lunarpayChargeId` unique (history, plus `failed:<id>` declines and old `recon:*` placeholders); `amountCents`, `refundedCents`; `status` (`paid`\|`pending`\|`refunded`\|`failed`\|`authorized`\|`voided`); `paymentMethodType`; `description`; `paymentLinkId?`. |
| `Subscription` | Recurring plan. | `processor` (`fortis` = RevOS bills it; anything else is from before Dec 2026 and billed by nobody); `frequency` (`weekly`\|`monthly`\|`quarterly`\|`yearly`); `status` (`active`\|`cancelled`); `startOn?`, `nextPaymentOn?`, `billingAnchorOn?`; `paymentLinkId?`; history: `lunarpaySubscriptionId` unique. |
| `PaymentSchedule` | Installment plan (fixed dated payments). | `processor` (as on Subscription); `status` (`active`\|`completed`\|`cancelled`); `totalAmountCents`, `paidAmountCents`; `paymentsJson` (the items RevOS charges); history: `lunarpayScheduleId` unique. |
| `BillingAttempt` | One try at charging a period, written before Fortis is called. | Unique on kind + target + period + attempt, so a period is never charged twice ([`fortis.md`](./fortis.md#billing-rules-srclibbillingts)). |
| `CheckoutSession` | Payment link: one-time **or reusable**. | `token` + `lunarpaySessionId` (history) + `url` unique-ish; `mode` (`payment`\|`subscription`\|`combined`\|`save_card`\|`master`); `status` (`open`\|`completed`\|`expired`); `isGlobal`; `metadataJson`. Reusable link rows stay `open` and spawn many charges/subscriptions. |

> **`status` string enums are stored as plain strings**, not Prisma enums.
> The comments in `schema.prisma` list the accepted values; keep those and the
> code in sync. `Charge.status` also carries `authorized`/`voided` for holds
> (see [`payments.md`](./payments.md)) beyond the values in the schema comment.

### Reporting / revenue share

| Model | Purpose |
| --- | --- |
| `CareCredit` | Money a patient paid the clinic directly via external financing (e.g. CareCredit). RevOS never touches the cash and no card is charged — a manual log. `source` = `manual`\|`master_link`. Split like a down payment; RevOS's share is *owed to RevOS* (subtracted from the clinic balance). |
| `AdvancedCost` | Costs RevOS fronted for a clinic (supplements, booklets, other). `customerId` null = clinic-wide. Reduces RevOS net profit. |
| `ClinicPayout` | Money RevOS has remitted to a clinic. Reduces the clinic balance. |
| `SavedReport` | Saved report filter config (`filtersJson`) + optional `snapshotJson`. |

Full math in [`reporting.md`](./reporting.md).

### Clinical record

| Model | Purpose |
| --- | --- |
| `ChartWeek` | One week of the program chart (scheduled / completed / progress notes), keyed by `(customerId, weekNumber)`. Editing a week overwrites its note. |
| `CustomerNote` | One entry in the profile's **Notes** feed: `body` (encrypted at rest), `authorId` (no FK), `createdAt` — the date the feed shows. Append-only: never edited; removal sets `deletedAt`/`deletedById` and hides it. Merge and move-clinic carry notes along. Logic in `src/lib/customer-notes.ts`. |

### Audit & integrations

| Model | Purpose |
| --- | --- |
| `AuditLog` | Sensitive-action trail: `actorId/Role`, `clinicId?`, `action` (e.g. `clinic.create`, `impersonate.start`, `charge.create`), `targetType/Id`, `metadata` (JSON string). Written by `logAudit()`; never throws. |
| `InBodyTest` | One body-composition scan from LookinBody. `dedupeKey` unique; identifiers (`account`, `equipSerial`, `phone`, `phoneNormalized`, `testedAt`); 7 core + 10 segmental metric floats + `visceralFatLevel`; `resultStatus` (`pending`\|`fetched`\|`matched_no_data`\|`unmatched`\|`error`); `matchStatus` (`unmatched`\|`auto`\|`manual`\|`ambiguous`); `rawJson`/`webhookJson`. Auto-pairs to a `Customer` by normalized phone. |

Details in [`inbody.md`](./inbody.md).

### Call center

| Model | Purpose |
| --- | --- |
| `Lead` | A person to call for one clinic. `@@unique([clinicId, phone])` (10-digit phone). Dial Desk `stage` (`new`\|`cycle`\|`nurture`\|`booked`\|`resched`\|`handed`\|`showed`\|`lost`\|`dnq`\|`dnc`), try counters, the clinics' sheet detail (`lostReason` for lost and not-qualified reasons, `callbackReason`, `bookedVia`), clinic-local due days (`YYYY-MM-DD`), `callbackAt`, `apptAt`, confirmation touches, encrypted `lastNote`, `consentAt/consentSource` (written consent for auto-dial), import provenance, optional `customerId` once a patient, soft claim (`claimedById/claimedUntil`). |
| `LeadActivity` | Every result or status change (`kind` = list section or `mark`/`inbound`/`import`, `outcome`, `touch`, `scheduledAt`, encrypted `note`, clinic-local `day`). The day's list and the report are rebuilt from it. |
| `LeadCall` | One Telnyx call: direction, mode (`manual`\|`auto`), `dialNumber` (2 = the double-dial), status, Telnyx ids, AMD result, hangup cause, timestamps, logged outcome. |
| `DialerSession` | An agent's live line: mode, status, the parked agent leg (`agentCallControlId`), current call/lead. |
| `CallRules` | Per-clinic calling rules (hours, days, tries, spacing, 24-hour cap, double-dial, confirmations, auto-dial settings). |
| `CallDay` | Extra new leads added to one clinic's list for one day. |
| `ClinicPhoneNumber` | Telnyx numbers per clinic (`e164` unique, `isDefault` = calls go out from it). |
| `CallCenterAccess` | Which clinics a `CALL_AGENT` works (`@@id([userId, clinicId])`). `User.isCallDirector` marks an agent who also sees the Team report and sets goals. |
| `CallCenterSettings` | One row (`default`): the Telnyx object ids RevOS created, each caller's daily goals (`repDailyDials`, `repDailyBooked`), and texting settings (`smsEnabled`, `marketingEnabled`, `smsFromNumber`, `telnyxMessagingProfileId`, `smsHelpText`). |
| `CallGoal` | A clinic's goals for one month (`@@id([clinicId, month])`, `month` = `YYYY-MM`): consults `booked`, `showed`. |
| `LeadImport`, `ClinicIntegration`, `ClinicConnectLink` | Lead imports, clinic CRM connections (encrypted credentials), and the clinic's one-page connect link. See [`call-center-import.md`](./call-center-import.md). `LeadImport.source`/`via` are `sheet` for leads the Google Sheet sync started. |
| `ClinicSheetSync` | A clinic's Google Sheet sync, one per clinic (`clinicId` unique): the sync key's sha256 (`tokenHash`, unique) and last 4 characters (`tokenHint`), `style` (`detailed`\|`simple` status words), the sheet's `sheetName`/`sheetUrl`, `revokedAt`, `lastPushAt`/`lastPullAt`, `lastError`, `rowsLinked`. `Lead.sheetStatus` is the status text the sheet shows now and `Lead.sheetSyncedAt` when it last synced that lead (null = never linked). Sheet changes are `LeadActivity` rows with kind `sheet` (outcomes `status`, `note`, `appt`, `callback`). See [`sheet-sync.md`](./sheet-sync.md). |

`User` also gains `telnyxCredentialId` / `telnyxSipUsername` (the agent's
browser phone). Texting adds `LeadActivity` rows with `kind` `sms` (outcomes
`sms_out`, `sms_in`, `sms_stop`, `sms_start`, `conf` for a YES) and `mark` /
`texts_ok` for a spoken yes.

### Texting

| Model | Purpose |
| --- | --- |
| `SmsMessage` | One text sent or received: `phone` (10 digits), `direction` (`out`\|`in`), `kind` (`optin_confirm`, `appt_booked`, `appt_d2`/`d1`/`d0`, `appt_missed`, `appt_moved`, `appt_cancelled`, `confirm_reply`, `help`, `stop`, `start`, `offer`, `test`, `inbound`), `purpose` (`appointments`\|`marketing`\|`reply`\|`optin`\|`test`), encrypted `body`, `refAt` (the appointment; reminder dedupe with `leadId` + `kind`), `status` (`queued`\|`sent`\|`delivered`\|`failed`\|`skipped`\|`received`), `skipReason`, `sendAfter` (held until), `telnyxMessageId` (unique), `error`, `sentById`, `sentAt`. Optional `clinicId` / `leadId` (`SetNull`). |
| `SmsConsent` | Current text consent per phone (`phone` is the id): `appointments`, `marketing`, `source`, `optedOutAt`. The AuditLog `sms_consent.*` rows are the permanent record. |

Details in [`texting.md`](./texting.md).

`LeadActivity.kind` is also `flash` when an implementor's flash report updated
the lead (outcomes `flash_sold`, `flash_not_sold`, `flash_nq`, `flash_push`).

### Daily flash reports

| Model | Purpose |
| --- | --- |
| `FlashAccess` | Which clinics an `IMPLEMENTOR` files reports for (`@@id([userId, clinicId])`). |
| `FlashReport` | One person's report for one clinic and clinic-local `day` (`@@unique([clinicId, day, userId])`): `implementorId?` (their Implementor record when last saved), `notes` (encrypted), `submittedAt?` (null = draft). `userId` is `onDelete: Restrict`: deactivate users, don't delete them. |
| `FlashConsult` | One consult row: `firstName` + `lastInitial` only, `time` (`HH:mm`), `status` (`sold`\|`not_sold`\|`nq`\|`push`\|null), and for Sold rows `downPaymentCents`, `downPaymentDay`, `method` (`revos`\|`care_credit`\|`cherry`\|`cash`\|`patientnow`\|`other` + `methodOther`), `rpaFiled`; `position`; `leadId?` (the call-center lead it came from; a plain column, no foreign key), `customerId?` (SetNull), `leadSyncedStatus` (last result sent to the call center). Cascades with its report. |

See [`flash-report.md`](./flash-report.md).

## Delete semantics

- `Customer`, `Clinic`, and other parents use `onDelete: SetNull` for most
  optional relations so history (charges, care credits, InBody tests) survives a
  clinic/customer being removed.
- `PaymentMethod`, `Charge`, `Subscription`, `PaymentSchedule`, `CareCredit`
  cascade-delete with their owning `Customer` (`onDelete: Cascade`).

## Money conventions (repeat, because it matters)

- Store and compute in **cents** (`Int`). Format for humans with
  `formatMoneyCents` (`src/lib/format.ts`).
- Parse user input with `parseMoneyInputToCents`.
- Fortis takes and returns integer cents too, so nothing in RevOS works in
  dollars except formatting for people.

Next: [`auth-and-tenancy.md`](./auth-and-tenancy.md).
