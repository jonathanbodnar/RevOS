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
| RevOS sale (any charge that isn't a renewal) | base × (100 − RevOS %) | the commission, on the sale's first payment only | 0 | 0 | share − fee |
| Renewal (`Subscription renewal`) | base − RevOS recurring share | 0 | 0 | 0 | share |
| Care Credit / cash / Cherry / PatientNow / other | amount × (100 − RevOS %) | the commission, if it's the sale's first payment | the whole amount | 0 | share − fee − amount (negative) |
| Automations tier (once a month while on) | 0 | 0 | 0 | the monthly fee | −fee |
| Refund (`refund`) | the change | the saved commission, only when nothing is left collected | 0 | 0 | the change |

- **The implementor fee comes out of the clinic's due** (JB, Dec 15 2026). A
  $1,500 sale ($1,558.89 with the card fee) is $750 / $750, and the clinic is
  due $750 − $140 = **$610**. The base always splits into clinic due + RevOS
  share + commission, so the commission doesn't reduce RevOS NET.
- **Exactly one commission per sale, never per payment.** It goes on the
  sale's first payment (`pickSaleAnchors`, `anchors.ts`): the patient's
  earliest payment that isn't a renewal and still has money collected,
  whether a RevOS charge, Care Credit or a sale paid at the clinic (main's
  `firstSaleByCustomer` notion). Installments 2..n, add-ons and renewals carry
  none, and a sale paid partly by card and partly by Care Credit is docked
  once. $1,500 at once, 3 × $500 or 6 × $250: the clinic gets $610 in all and
  the implementor $140 once. Reports, runs, earnings, payroll and the API all
  use it.
- A sale the clinic collected itself: a $1,500 cash sale means the clinic owes
  RevOS $750 + $140 = **$890**.
- The **RevOS Automations tier** (`ClinicAutomationsPeriod`): a per-clinic
  switch (super admin, Clinics → Edit) with a monthly fee ($300 default) and a
  start date. For each month it's on, the fee is taken on the start day (Jan 31
  → Feb 28 → Mar 31): **−$300** from what's due to the clinic, its own line.
  It isn't a card charge and doesn't turn any feature on. No month is charged
  twice: a start before the last period ended, or on a day a settled payout
  run covers, is refused; restarting in a month already charged starts at the
  next monthly date (off Dec 15 after the Dec 10 fee, on Dec 20 → Jan 10).
  Once a fee was taken the start day is fixed; a new fee starts at the next
  monthly date; switching it off ends it that day (no fee that day).
- Periods are **Central** calendar days (RevOS bills at 8 PM Central).
  Date-only values (payout and invoice dates, outside payments, the
  Automations fee) are stored at noon UTC, so Dec 1 stays Dec 1 in Central.

Clinic balance:

```
balance = Σ clinic share of RevOS-collected money
        − Σ implementor commissions
        − Σ RevOS's share of money the clinic collected itself
        − Σ Automations fees
        − Σ payouts + Σ invoice payments
        = Σ line.net − payouts + invoice payments
```

Negative: the clinic owes RevOS. In clinic earnings and the API a charge
counts in full in its month and each refund in the month it was made (from
the `charge.refund` audit rows; a refund RevOS didn't log itself is dated at
the charge), as payout runs take refunds on the next run.

## Payout runs (`runs.ts`, Admin → Payouts)

One statement per clinic and period of whole days that are over. Super admins
and the billing department.

- **What a run takes:** every payment no run has claimed yet (checked across
  all clinics' runs) paid on or before the period's last day, from the
  clinic's floor (its first run's start, and never a day the workbook already
  paid: `Clinic.payoutsPaidThrough`). So a hold captured later, an ACH payment
  that cleared later or a charge the reconciler backdated is paid by the next
  run. Rows a workbook import created were settled in the workbook and aren't
  taken.
- **No gaps:** each run starts the day after the clinic's last run; only the
  latest draft can be deleted.
- **Draft**: computed from the payments, recomputed on demand. Each payment's
  line has a unique `lineKey`, so a payment is on one run only.
- **Settle** recomputes first and refuses if the total isn't the one the
  person looked at. Positive total → **paid** (a `ClinicPayout` is recorded;
  send the check yourself). Negative → **invoiced** (a `ClinicInvoice` for
  what the clinic owes, due in 14 days by default). Zero → **closed**.
- **Refunds** are followed by charge: a refund on a sale a settled run paid is
  a `refund` line on the clinic's next run, even if the patient moved to
  another clinic since (the clinic that was paid gives it back). Its
  commission comes from the saved sale line (a full refund of a $1,500 sale
  takes back the $610).
- **Reopen** (super admins only) removes the payout or the unpaid invoice it
  recorded and makes it a draft again. A reopened run keeps its sales as it
  paid them when a later run already took refunds on them.
- Outside payments and Care Credit counted by a settled run can't be deleted
  until the run is reopened, and a run's payout can't be deleted from Reports.
- A clinic with settled runs or invoices, or a patient on a settled run or a
  paid payroll run, can't be deleted (deactivate them instead).
- CSV per run. The Payouts page shows balances for the last 12 months and
  pages through runs and invoices.

## Invoices (`invoices.ts`)

Numbered per clinic (`001`, `002`, …; imported ones keep the workbook's
number). Record each payment when it arrives; never more than what's left.
Void only an unpaid one that isn't from a run. There's no pay link: the
patient pay page would book a clinic's payment as a patient sale.

## Implementor payroll (`payroll.ts`, Admin → Payroll)

Paid on the 1st and 15th: the 15th pays sales from the 1st–14th, the 1st
pays the 15th to the month's end (`payrollPeriodFor`). A run holds each
implementor's commission once per sale (the same sale anchor as payouts,
keyed `commission:sale:<customerId>`, never on two runs) plus bonuses a
person adds. Like payout runs it takes every sale not paid yet up to its last
day from the first payroll run's start, and runs follow each other with no
gaps. Sales from a workbook import were paid in the workbook. Mark paid when
the implementors are paid; reopen is super admin only. A commission already
paid isn't clawed back if the sale is refunded later (add a negative bonus).

## Clinic earnings (`/clinic/earnings`)

Clinic admins (never providers) see this month, last month, this year or all
time: collected, their share, implementor fees, what they collected
themselves, the Automations fee, payouts, invoice payments and the balance,
then the lines linked to the patient, newest first (at most 500 on the page).
The CSV (`GET /api/clinic/earnings/csv?p=`) is built on the server with every
line.

## The clinic API (`/api/v1/clinic/*`, `src/lib/clinic-api/`)

Read-only, per clinic. Clinic admins (or a super admin inside the clinic)
make and revoke keys on `/clinic/api`, which also documents the endpoints.

- Keys look like `revos_live_…`; only a SHA-256 hash is stored and the key is
  shown once. Send `Authorization: Bearer <key>`.
- 60 requests a minute per key; repeated bad keys from one IP are throttled.
- Use is audited once per key, endpoint and minute (`clinic_api.request`, with
  the previous minute's call count), by key id, never the key.
- Each call reads only the requested window. No card data; a patient is
  `{ id, name }`.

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
and sends only the Members, Payout and Invoices tabs (at most 8 MB).

- Members/Payout rows (found by header text): each sale is matched to the
  patient (full name, "Last, First", or first name + last initial), their RevOS
  charge (same price or total within 10 days) and their $250 plan.
- Money the clinic collected itself → an `OutsidePayment` (or Care Credit),
  unless RevOS already has it. These count as settled in the workbook (its
  checks and invoices): payout runs, payroll and the anomaly check skip them.
- The implementer → credited to the patient only if nobody is.
- Invoices tab → `ClinicInvoice` with what was paid as a payment.
- Past checks (the Payout tab's sections, opt-in) → `ClinicPayout`s, unless a
  matching payout is already recorded, and the clinic's
  `payoutsPaidThrough` moves to the last day they covered, so runs never pay
  those days again. A check over days RevOS runs already cover is refused.
- Preview first; re-running only adds what's new (import keys); **Undo**
  removes the batch's rows, clears the implementor credits it set and puts the
  paid-through day back. It's refused if a settled run counted its rows, if a
  paid payroll run paid commission on them (or for a patient it credited), or
  if runs were settled after it. The match report lists every row that didn't
  line up, linked to the patient.

## Anomaly checks (`src/lib/anomalies/money.ts`)

`moneyChecks`, in `allChecks` (Admin → Anomalies), one item per patient:
- `outside_payment_not_invoiced`: money a clinic collected itself, a week old,
  on no settled payout run (since the clinic's first run, or 60 days). Rows a
  workbook import created and days the workbook already paid out are skipped.
- `plan_without_implementor`: an active plan for a patient no implementor is
  credited with.

## Telemetry

Views: `ui.admin_payouts.view`, `ui.admin_payout_run.view`,
`ui.admin_invoice.view`, `ui.admin_payroll.view`, `ui.admin_payroll_run.view`,
`ui.admin_payout_import.view`, `ui.admin_payout_import_report.view`,
`ui.clinic_earnings.view`, `ui.clinic_api.view`.
Taps and errors (`/api/events`): `ui.payouts.open|cancel|csv|error`,
`ui.payout_import.file|error`, `ui.automations.error`,
`ui.outside_payment.error`, `ui.clinic_api_key.copy`, `ui.clinic_api.error`.
Actions (routes): `payout_run.create|refresh|settle|
reopen|delete` (and `*_failed`), `clinic_invoice.create|payment|void`,
`payroll_run.create|refresh|bonus_add|bonus_remove|pay|reopen|delete`,
`clinic.automations.update`, `outside_payment.create|delete`,
`payment_import.preview|apply|undo`, `clinic_api_key.create|revoke`,
`clinic_api.request` (once per key, endpoint and minute), `clinic_earnings.csv`.
