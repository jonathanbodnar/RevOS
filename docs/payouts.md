# Payouts, invoices, payroll and the clinic API (RevOS 2.0)

What RevOS owes each clinic, how it's settled, and how clinics read their
own money. Nothing here moves money: payouts, invoice payments and payroll
are records of what people paid by hand.

Core files: `src/lib/payouts/` (`rules.ts` math, `ledger.ts`, `runs.ts`,
`invoices.ts`, `payroll.ts`, `automations.ts`, `workbook*.ts`),
`src/lib/clinic-api/`, `src/lib/anomalies/money.ts`. SQL:
`prisma/sql/2026-12-v2-money.sql` (additive; run before deploying).

## The rules (`rules.ts`)

All money is integer cents. Every payment becomes a **line** with the same
fields, used by payout runs, the admin reports' clinic balance, clinic
earnings and the clinic API:

| Line | Clinic share | Implementor fee | Collected by clinic | Deduction | Net to clinic |
| --- | --- | --- | --- | --- | --- |
| RevOS sale (any charge that isn't a renewal) | base × (100 − RevOS %) | the patient's implementor's commission | 0 | 0 | share − fee |
| Renewal (`Subscription renewal`) | base − RevOS recurring share | 0 | 0 | 0 | share |
| Care Credit / cash / Cherry / PatientNow / other | amount × (100 − RevOS %) | the sale's commission | the whole amount | 0 | share − fee − amount (negative) |
| Automations tier (once a month while on) | 0 | 0 | 0 | the monthly fee | −fee |
| Refund after a run paid (`refund`) | the change | the change | 0 | 0 | the change |

- **The implementor fee comes out of the clinic's due** (JB, Dec 15 2026). A
  $1,500 sale ($1,558.89 with the card fee) is $750 / $750, and the clinic is
  due $750 − $140 = **$610**. The base always splits into clinic due + RevOS
  share + commission, so the commission doesn't reduce RevOS NET.
- A sale the clinic collected itself: a $1,500 cash sale means the clinic owes
  RevOS $750 + $140 = **$890**.
- The **RevOS Automations tier** (`ClinicAutomationsPeriod`): a per-clinic
  switch (super admin, Clinics → Edit) with a monthly fee ($300 default) and a
  start date. For each month it's on, the fee is taken on the start day (Jan 31
  → Feb 28 → Mar 31): **−$300** from what's due to the clinic, its own line.
  It isn't a card charge and doesn't turn any feature on. Once a fee was taken
  the start day is fixed; a new fee starts at the next monthly date; switching
  it off ends it that day (no fee that day).
- Which payments carry a commission: every sale (as the reports always
  counted: each charge that isn't a renewal, while money remains collected),
  plus Care Credit and outside payments, when the patient (or the outside
  payment) has an implementor. Renewals never do.
- Periods are **Central** calendar days (RevOS bills at 8 PM Central).

Clinic balance:

```
balance = Σ clinic share of RevOS-collected money
        − Σ implementor commissions
        − Σ RevOS's share of money the clinic collected itself
        − Σ Automations fees
        − Σ payouts + Σ invoice payments
        = Σ line.net − payouts + invoice payments
```

Negative: the clinic owes RevOS.

## Payout runs (`runs.ts`, Admin → Payouts)

One statement per clinic and period of whole days that are over. Super admins
and the billing department.

- **Draft**: computed from the payments, recomputed on demand. Each payment's
  line has a unique `lineKey`, so a payment is on one run only; runs of one
  clinic can't overlap.
- **Settle** recomputes first and refuses if the total isn't the one the
  person looked at. Positive total → **paid** (a `ClinicPayout` is recorded;
  send the check yourself). Negative → **invoiced** (a `ClinicInvoice` for
  what the clinic owes, due in 14 days by default). Zero → **closed**.
- A refund on a charge a settled run already paid shows up as a `refund` line
  on the next run (a full refund of a $1,500 sale takes back the $610).
- **Reopen** (super admins only) removes the payout or the unpaid invoice it
  recorded and makes it a draft again. Drafts can be deleted.
- Outside payments and Care Credit counted by a settled run can't be deleted
  until the run is reopened.
- CSV per run.

## Invoices (`invoices.ts`)

Numbered per clinic (`001`, `002`, …; imported ones keep the workbook's
number). Record each payment when it arrives; never more than what's left.
Void only an unpaid one that isn't from a run. There's no pay link: the
patient pay page would book a clinic's payment as a patient sale.

## Implementor payroll (`payroll.ts`, Admin → Payroll)

Paid on the 1st and 15th: the 15th pays sales from the 1st–14th, the 1st
pays the 15th to the month's end (`payrollPeriodFor`). A run holds each
implementor's commission on the period's sales (`commission:<source>:<id>`,
never on two runs) plus bonuses a person adds. Mark paid when the
implementors are paid; reopen is super admin only.

## Clinic earnings (`/clinic/earnings`)

Clinic admins (never providers) see this month, last month, this year or all
time: collected, their share, implementor fees, what they collected
themselves, the Automations fee, payouts, invoice payments and the balance,
then every line linked to the patient. CSV.

## The clinic API (`/api/v1/clinic/*`, `src/lib/clinic-api/`)

Read-only, per clinic. Clinic admins (or a super admin inside the clinic)
make and revoke keys on `/clinic/api`, which also documents the endpoints.

- Keys look like `revos_live_…`; only a SHA-256 hash is stored and the key is
  shown once. Send `Authorization: Bearer <key>`.
- 60 requests a minute per key; repeated bad keys from one IP are throttled.
- Every request writes a `clinic_api.request` AuditLog row (key id, endpoint).
- No card data; a patient is `{ id, name }`.

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/clinic/earnings?from&to` | Totals for the days (default this month). |
| `GET /api/v1/clinic/payments?from&to&limit&cursor` | The lines behind them. |
| `GET /api/v1/clinic/subscriptions?status&limit&cursor` | Plans: status, amount, frequency, next date, how it ended. |
| `GET /api/v1/clinic/payouts?limit&cursor` | Payouts, with the run's period. |
| `GET /api/v1/clinic/invoices?status&limit&cursor` | Invoices: amount, paid, remaining. |

Lists return `{ data, nextCursor }`; pass `nextCursor` back as `cursor`.

## Workbook import (`workbook*.ts`, Admin → Payouts → Import)

Lisa's program revenue workbook, one per clinic. The browser reads the file
and sends only the Members, Payout and Invoices tabs.

- Members/Payout rows (found by header text): each sale is matched to the
  patient (full name, "Last, First", or first name + last initial), their RevOS
  charge (same price or total within 10 days) and their $250 plan.
- Money the clinic collected itself → an `OutsidePayment` (or Care Credit),
  unless RevOS already has it.
- The implementer → credited to the patient only if nobody is.
- Invoices tab → `ClinicInvoice` with what was paid as a payment.
- Past checks (the Payout tab's sections, opt-in) → `ClinicPayout`s, unless a
  matching payout is already recorded.
- Preview first; re-running only adds what's new (import keys); **Undo**
  removes the batch's rows and clears the implementor credits it set (refused
  if a settled run counted them). The match report lists every row that didn't
  line up, linked to the patient.

## Anomaly checks (`src/lib/anomalies/money.ts`)

`moneyChecks` for the anomaly queue:
- `outside_payment_not_invoiced`: money a clinic collected itself, a week old,
  on no settled payout run (since the clinic's first run, or 60 days).
- `plan_without_implementor`: an active plan for a patient no implementor is
  credited with.

## Telemetry

Views: `ui.admin_payouts.view`, `ui.admin_payout_run.view`,
`ui.admin_invoice.view`, `ui.admin_payroll.view`, `ui.admin_payroll_run.view`,
`ui.admin_payout_import.view`, `ui.admin_payout_import_report.view`,
`ui.admin_open_patient.view`, `ui.clinic_earnings.view`, `ui.clinic_api.view`.
Taps and errors (`/api/events`): `ui.payouts.open|cancel|csv|error`,
`ui.payout_import.file|error`, `ui.automations.error`,
`ui.outside_payment.error`, `ui.clinic_api_key.copy`, `ui.clinic_api.error`,
`ui.open_patient.error`. Actions (routes): `payout_run.create|refresh|settle|
reopen|delete` (and `*_failed`), `clinic_invoice.create|payment|void`,
`payroll_run.create|refresh|bonus_add|bonus_remove|pay|reopen|delete`,
`clinic.automations.update`, `outside_payment.create|delete`,
`payment_import.preview|apply|undo`, `clinic_api_key.create|revoke`,
`clinic_api.request`.
