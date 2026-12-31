# Payouts, invoices, payroll and the clinic API (RevOS 2.0)

What RevOS owes each clinic, how it's settled, and how clinics read their
own money. Nothing here moves money: payouts, invoice payments and payroll
are records of what people paid by hand.

Core files: `src/lib/payouts/` (`rules.ts` math, `commission.ts` each
patient's commission, `sources.ts` moves/refund dates/workbook coverage,
`runs.ts`, `ledger.ts`, `invoices.ts`, `payroll.ts`, `automations.ts`,
`workbook*.ts`), `src/lib/clinic-api/`, `src/lib/anomalies/money.ts`. SQL:
`prisma/sql/2026-12-v2-money.sql` (additive; run before deploying). The
scenarios (`scenarios.test.ts`) run a patient's money through runs, payroll
and the ledger end to end.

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
| Refund (`refund`) | the change | 0 (the commission given back here when no sale money is left) | 0 | 0 | the change |
| Commission (`commission`) | 0 | docked late, or given back (−) | 0 | 0 | −fee |

- **The implementor fee comes out of the clinic's due** (JB, Dec 15 2026). A
  $1,500 sale ($1,558.89 with the card fee) is $750 / $750, and the clinic is
  due $750 − $140 = **$610**. The base always splits into clinic due + RevOS
  share + commission, so the commission doesn't reduce RevOS NET.
- **Exactly one commission per patient, never per payment.** It goes on the
  sale's first payment (`pickSaleAnchors`, `anchors.ts`): the patient's
  earliest payment that isn't a renewal and still has money collected,
  whether a RevOS charge, Care Credit or a sale paid at the clinic (main's
  `firstSaleByCustomer` notion). Installments 2..n, add-ons and renewals carry
  none, and a sale paid partly by card and partly by Care Credit is docked
  once. $1,500 at once, 3 × $500 or 6 × $250: the clinic gets $610 in all and
  the implementor $140 once. A returning patient's second program carries
  none (one per patient, as it stands).
- **One commission state per patient** (`commission.ts` `commissionStates`,
  `rules.ts` `commissionMove`): the first payment, who's owed it, what payout
  runs already took and whether payroll paid it. Runs, payroll, earnings, the
  clinic API and Reports all decide from it:
  - once a run docked it, no run docks it again, even when a backdated Care
    Credit or a hold captured later becomes the first payment;
  - it's given back only when **no sale money is left** at all (the first
    installment refunded while the second is paid keeps it docked), by the
    clinic whose run took it, at what it took;
  - someone credited after the run that paid the sale settled is docked on
    that clinic's next run as a `commission` line, as payroll pays it then;
  - payroll's "already paid" is by patient, so a merge never pays it twice.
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
  monthly date; switching it off ends it that day (no fee that day). Changes
  to one clinic run one at a time (a Postgres advisory lock per clinic), so two
  saves at once can't open two periods.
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

Negative: the clinic owes RevOS.

**The clinic ledger** (`ledger.ts`: clinic earnings, the clinic API, the
Reports clinic balances and the Payouts page) is the runs' own numbers:
- a period a settled run covers shows that run's lines as they were paid;
  late money a later run took counts on that run's days (`bookedOn`), so a
  past month never changes after the fact;
- after the last settled run, what the next run would hold, with each sale in
  full on its day and each refund on the day it was made;
- before the clinic's runs start (paid by the workbook, or before its first
  run), the payments as they were, at their dates.

Refund dates come from the `charge.refund` and `charge.refunded.webhook`
audit rows; a refund nothing explains is dated at the charge. A payment
belongs to the clinic the patient was at when they paid (`customer.move_clinic`
audit rows; moving a patient re-points their charges), or the clinic whose run
paid it. A patient who had no clinic and was assigned one paid for that
clinic, and a charge or Care Credit saved with no clinic counts for the
patient's clinic (`sources.ts` `paidAt`).

## Payout runs (`runs.ts`, Admin → Payouts)

One statement per clinic and period of whole days that are over. Super admins
and the billing department.

- **What a run takes:** every payment no run has claimed yet (checked across
  all clinics' runs) paid on or before the period's last day, from the
  clinic's floor (its first run's start, after `Clinic.payoutsPaidThrough`).
  So a hold captured later, an ACH payment that cleared later or a charge the
  reconciler backdated is paid by the next run. Before the floor, only what
  the workbook didn't have: each import keeps the charges RevOS had paid
  through its paid-through day (`coveredChargeIds`), so one dated then that
  settled after the import, or Care Credit or a clinic-collected sale logged
  after it, is taken by the next run. Rows a workbook import created were
  settled in the workbook and aren't taken. Payments before a clinic's first
  run (without a workbook) are never on a run: start its first run where its
  manual payouts stopped.
- **Whose payment:** the clinic the patient was at when they paid, even if
  they moved before the run was made.
- **No gaps:** each run starts the day after the clinic's last run; only the
  latest draft can be deleted.
- **Draft**: computed from the payments, recomputed on demand. Each payment's
  line has a unique `lineKey`, so a payment is on one run only.
- **Settle** recomputes first and refuses if the total isn't the one the
  person looked at. Positive total → **paid** (a `ClinicPayout` is recorded;
  send the check yourself). Negative → **invoiced** (a `ClinicInvoice` for
  what the clinic owes, due in 14 days by default). Zero → **closed**.
- **Refunds** count as of the period's last day: a sale refunded after it is
  paid in full, and the refund is a `refund` line on the next run (so a run
  made on Jan 6 for December doesn't move December's numbers). They're
  followed by charge: a refund on a sale a run paid goes to that clinic's
  next run, even if the patient moved since. The commission comes back only
  when no sale money is left (a full refund of a $1,500 sale takes back the
  $610).
- **Chargebacks** count like refunds (JB, Dec 2026; `docs/disputes.md`,
  `src/lib/disputes/chargeback-math.ts`, `rules.ts` `chargebackLines`). A
  run's `chargeback` line for a charge reconciles: what the charge's
  chargeback history takes as of the run's last day (on top of its refunds,
  never both: `chargebackTargetAt`) less what its chargeback lines on earlier
  runs took. It goes on the run that pays the sale, or the next run of the
  clinic whose run paid it, keyed `chargeback:<charge>:fix:<n>` (stable on
  reruns). A change recorded late is corrected by the next run; a run
  reopened after a later run took a line for the charge keeps its own. The
  clinic ledger shows the same total with each change on its own day. A sale
  fully charged back gives the commission back, as a full refund does: the
  take-back goes on the chargeback line, and payroll doesn't pay it. On the
  statement, the invoice and the CSV a line reads "Chargeback (case …)" or
  "Chargeback reversed (case …)". The clinic balance counts a chargeback
  line's share under `chargebacksCents` (Chargebacks columns on Admin →
  Payouts and Reports, the earnings card, the clinic API) and a commission
  it gives back under fees. Reports read the same history
  (`chargeGoneAsOf`), so they agree.
- **Chargebacks on workbook-paid charges** (and anything else before the
  clinic's floor): no run takes them back, the same as refunds then, and the
  ledger doesn't show them. Reports match: the clinic's share isn't cut and
  RevOS's share takes the loss (`ledger.ts` `chargebackScopes`). Flagged to JB.
- **Reopen** (super admins only) removes the payout or the unpaid invoice it
  recorded and makes it a draft again. A reopened run keeps its sales as it
  paid them when a later run already took refunds on them.
- Outside payments and Care Credit counted by a settled run can't be deleted
  until the run is reopened, and a run's payout can't be deleted from Reports
  (Reports labels it with its run, and workbook payouts as imported).
- **Manual payouts:** once a clinic has payout runs, Reports' "Log payout"
  refuses a date on or after its first run's start (a run would pay it again);
  earlier dates still work.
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
implementor's commission once per patient (the same commission state as
payout runs, keyed `commission:sale:<customerId>`; "already paid" is any
payroll commission line for that patient, so a merge carries it to the kept
patient) plus bonuses a person adds. Like payout runs it takes every sale not
paid yet up to its last day from the first payroll run's start, and runs
follow each other with no gaps; someone credited later is paid by the next
run. Each line names the clinic the patient paid at. Sales from a workbook
import were paid in the workbook. Mark paid when the implementors are paid;
reopen is super admin only. A commission already paid isn't clawed back if
the sale is refunded later (add a negative bonus).

## Clinic earnings (`/clinic/earnings`)

Clinic admins (never providers) see this month, last month, this year or all
time: collected, their share, implementor fees, what they collected
themselves, the Automations fee, payouts, invoice payments and the balance,
then the lines linked to the patient, newest first (at most 500 on the page).
It reads the clinic ledger: a period RevOS already paid out shows exactly
what that payout paid; a late payment counts on the payout that paid it (the
line says when it was paid). The CSV (`GET /api/clinic/earnings/csv?p=`) is
built on the server with every line (`Date` it counts on, `Paid on`).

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
| `GET /api/v1/clinic/payments?from&to&limit&cursor` | The lines behind them (`date`: the day it counts on; `paidOn`: the payment's day). |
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
  what the workbook paid on those days again. The import keeps the charges
  RevOS had paid through that day (`changesJson.coveredChargeIds`); anything
  dated then that settles later is the next run's. A check over days RevOS
  runs already cover is refused.
- Preview first; re-running only adds what's new (import keys); **Undo**
  removes the batch's rows, clears the implementor credits it set and puts the
  paid-through day back. It's refused if a settled run counted its rows, if a
  paid payroll run paid commission on them (or for a patient it credited), if
  a settled run took the commission of a patient it credited, if a settled
  run paid a patient's later payments without a commission because the
  import's payment came first, or if a run was settled (`settledAt`) after it.
  The match report lists every row that didn't line up, linked to the patient.

## The payouts sheet (`sheet.ts`, `sheet-server.ts`, Admin → Payouts → Sheet)

One clinic's month as a spreadsheet, for super admins and billing. Each row is
a ledger line (a payment, refund, fee or a row added here) with RevOS's numbers,
read-only. On top:

- **Columns** (`PayoutSheetColumn`): text, number, money, date, checkbox or
  dropdown, at most 40. A money column can add to or take from the clinic's due
  (`effect`); its type and effect never change after it's made. "Show in
  Reports" totals it per clinic on the Reports page (checkboxes counted).
  Removing a column hides it; what a settled run paid stays paid.
- **Values** (`PayoutSheetCell`, one per column and row, `rowKey` from
  `rowKeyOf`): only on payments and added rows (`isEditableRow`; refund,
  commission and fee lines are recomputed, so they take none). The server
  takes the day and patient from the row's own record and checks it's the
  clinic's. A value in a money column that changes the due is a line
  `cell:<column>:<row>` (kind and method `adjustment`) that the next run takes,
  whatever day it's on (each line key is paid once). Such a column takes no
  minus: its setting says which way the money goes.
- **Rows** (`PayoutAdjustment`): money owed to the clinic (+) or by it (−) on a
  day (today or before), a line `adjustment:<id>` paid by the next run.
  Removing one removes the values on it.
- Once a settled run holds one of those lines, its value can't change and the
  row can't be edited or removed (add another row). Saving a value and
  settling a run take the same per-clinic lock (`lockSheet`), and settling
  refuses a run whose sheet lines no longer match the sheet
  (`assertSheetLinesCurrent`).
- Balances show sheet lines as their own figure (`ClinicBalance.adjustmentsCents`:
  the "Sheet" column on Payouts and Reports, "Adjustments" on clinic earnings,
  `adjustmentsCents` in the clinic API); Reports takes them from RevOS NET. Every change is a
  `payout_sheet.*` audit row (cell, column_create, column_update,
  column_remove, row_add, row_update, row_delete), with amounts but not text
  typed into text or dropdown columns.

The grid works like a spreadsheet: click a cell, type or press Enter to edit,
arrows / Tab / Enter move, Esc cancels, Delete clears, Ctrl/⌘+C and V copy and
paste.

## Anomaly checks (`src/lib/anomalies/money.ts`)

`moneyChecks`, in `allChecks` (Admin → Anomalies), one item per patient:
- `outside_payment_not_invoiced`: money a clinic collected itself, a week old,
  on no settled payout run (since the clinic's first run, or 60 days). Rows a
  workbook import created and days the workbook already paid out are skipped,
  except rows logged after the import (a run takes those).
- `plan_without_implementor`: an active plan for a patient no implementor is
  credited with.

## Telemetry

Views: `ui.admin_reports.view` (Reports, with its preset, dates, clinic and
implementor filters), `ui.admin_payouts.view`, `ui.admin_payout_run.view`,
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
Payouts sheet: `ui.admin_payout_sheet.view` (once per page load: clinic,
month); `ui.payout_sheet.pick|cell_edit|copy|paste|column|row|error` (detail =
the column type or which action, never a value); saves are the `payout_sheet.*`
audit rows.
