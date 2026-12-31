# Disputes (chargebacks)

When a patient disputes a card payment with their bank, Fortis lists the case
on its chargeback report. RevOS reads that report every 6 hours and keeps one
`Dispute` row per case (`src/lib/disputes/`).

## Where people see them

- **Admin → Disputes** (`/admin/disputes`, super admins and billing). Open
  cases come first. Each row shows:
  - the clinic, the patient and their implementor;
  - the amount, the bank's reason, which case on the payment it is, and Fortis's status;
  - the payment in RevOS and what RevOS shows for it;
  - whether RevOS is still billing the patient;
  - their last InBody scan, and how many cancellation requests and notes RevOS has.

  A red **Refunded AND charged back** means the charge was refunded in RevOS
  and the chargeback wasn't reversed, so the patient may have been paid back
  twice. Check the Fortis deposits. **Mark handled** records who dealt with a
  case and a note (stored encrypted). Answering the bank happens in Fortis.
  Billing sees a first name and last initial; only super admins can open the
  patient.
- **The patient's page:** a red "Disputed charge" banner, and a "Disputed"
  badge on the charge.
- **Slack:** the alerts channel the payment-failure alerts use
  (`SLACK_BOT_TOKEN` + `SLACK_ALERT_CHANNEL`). It gets one post per new case
  and one per status change, each naming the clinic, the amount, the reason,
  which case it is, the implementor and whether we're still billing. The
  patient's name is included only with `FAILED_PAYMENT_WEBHOOK_INCLUDE_PII`,
  as for payment alerts, and their contact details and card never are. The
  first import posts one summary instead of a post per old case (a first
  import that stopped part way and is run again within the hour still counts
  as the first). Billing sees no InBody date or notes and cancel-request
  counts on Admin → Disputes.

## How a case is matched

1. Fortis names the disputed sale by its `order_number`. RevOS finds the
   Fortis sale with that number, then the RevOS charge with that Fortis id.
2. If that finds nothing, RevOS looks for a paid or refunded charge with the
   card's last four, the exact amount, and a date within 3 days of the sale.
   It's used only when exactly one charge fits.
3. Otherwise the case stays "Not matched", and each run tries again.

Cases on the same sale are numbered by when they arrived. The 2nd is a second
chargeback or a pre-arbitration.

Fortis's statuses are `OPEN`, `CLOSED` and `REVERSED`. `REVERSED` means the
chargeback was reversed and the money came back to us. `CLOSED` doesn't say
who won, and RevOS shows it as "Closed".

## What a dispute does to billing (`billing-hold.ts`)

JB, Dec 2026: "Stop billing, alert". RevOS never resolves a case: answering,
accepting or fighting it happens in Fortis, and RevOS never changes a charge
because of one. When a **new** case arrives (any reason, unless it's already
reversed):

- the plan the disputed charge came from is put **on hold** (subscription or
  payment plan, found from its billing attempt, its plan item or its payment
  link), and so is every other active plan of the patient that charges the
  disputed card;
- the disputed card is **blocked**, with its duplicate rows (same patient,
  last 4 and expiry). RevOS refuses to charge it anywhere: renewals, retries,
  installments, one-off and hold charges, a new plan, swap card, restart, the
  no-show fee, the pay and save-card pages (the same card typed again stays
  blocked) and being made the default. `payments.charge` / `authHold` refuse
  it too (`PaymentError` "rejected"), whoever asks;
- plans on other cards keep billing. The Slack alert says what's held and
  what's still billing ("Billing held for … Resume in RevOS if they should
  keep paying"; "Still billing: subscription on ••1111, next …"). A case
  matched to its payment after its alert went out gets a "Billing held" post
  then.

A held plan is skipped by the billing run with outcome `held`: no charge, no
attempt row, no retry, no failed payment (so no collections, update-card or
failed-payment texts), and no renewal reminder text. A plan the billing run
finds on a blocked card is put on hold there.

**Resume** (super admins and billing; on the patient's page for super admins,
and on Admin → Disputes) asks for the next billing date (its due date, or
tomorrow when that's past) and a card without a dispute. A subscription bills
from that day (its billing day moves there, and earlier declines no longer
count); a payment plan's items due before that day move to it. **Unblock
card** (super admins) lets RevOS charge the card again; its plans stay held
until someone resumes them. Clinic users see the hold, read-only.

Cases the **first import** kept (`Dispute.firstImport`) are history: they
never hold a plan. On the first run after this shipped, their cards were
blocked only if no active plan used them (`billingAction` `historic`); the
others were left alone (`historic_in_use`) for JB to decide.
`Dispute.billingAction` records what each case did: `held`,
`nothing_to_hold`, `historic`, `historic_in_use` or `reversed`.

## Lost chargebacks count like refunds (`chargeback-math.ts`)

From the Dispute rows only (never the charge):

- the money is back with us only while the charge's latest case is
  `REVERSED`; otherwise it's charged back (`CLOSED` doesn't say who won, so it
  counts as lost);
- it goes out on the day the first case after the last reversal arrived (a
  pre-arbitration after a reversal takes it out again), and comes back when
  RevOS first saw `REVERSED` (a case the first import kept already reversed
  nets to nothing);
- a charge both refunded and charged back loses the larger of the two at
  each point in time, never both.

Payout runs take the clinic's share back on a **Chargeback** line (and give it
back on a later one if the bank reverses it): on the run that pays the sale,
or the next run of the clinic whose run paid it (`docs/payouts.md`). The
commission doesn't move (as for a refund that leaves sale money). Reports
show a separate **Chargebacks** figure and the clinic balances a
**Chargebacks** column; RevOS NET and revenue count the money as gone. The
clinic's earnings page and API (`chargebacksCents`, lines with `kind`
`chargeback`) show it too. A chargeback before a clinic's runs start (the
workbook paid that period) is history, like a refund then.

## Running it

- **Cron:** `.github/workflows/disputes-sync.yml` runs at :17 every 6 hours
  and calls `GET /api/cron/disputes-sync` with `Authorization: Bearer
  $CRON_SECRET`. It reads Fortis only. It stops starting work after 50 s
  (`more: true`) and the workflow calls it again. Every run is safe to repeat.
- **SQL:** `prisma/sql/2026-12-disputes.sql` adds one new table;
  `prisma/sql/2026-12-dispute-actions.sql` adds the hold and block columns
  (and marks the cases the first import kept). Apply both (production AND
  Dev; Prisma reads every column) before deploying, in that order.

## Records

- **Audit:**
  - `dispute.received`: a new case.
  - `dispute.status_changed`: from and to.
  - `dispute.alert`: each Slack post and whether Slack accepted it. A refused
    post is tried again on the next run.
  - `dispute.handled`: the length of the note, not its text.
  - `disputes.sync`: each run's counts.
  - `flow.winback.stopped` with `reason: disputed`.
  - `dispute.billing_held`: the plans held, the cards blocked and what's
    still billing (or, from the billing run, `by: "billing"`).
  - `dispute.card_blocked`, `dispute.card_unblocked`, `dispute.billing_resumed`
    (the new date, the card and whether it changed).
- **Views:**
  - `ui.admin_disputes.view`, with the filter and counts.
  - `ui.patient.dispute_banner.view`, with the number of cases and open ones.
  - `ui.patient.billing_hold.view`, with the held plans and blocked cards.
- **Taps:**
  - `ui.disputes.open_patient`
  - `ui.disputes.handle`: open, save, save_again or cancel.
  - `ui.disputes.filter`
  - `ui.disputes.error`
  - `ui.billing_hold.resume_open`, `ui.billing_hold.resume_save`,
    `ui.billing_hold.resume_cancel` (target = the plan, detail = patient or
    disputes), `ui.billing_hold.unblock` (target = the card),
    `ui.billing_hold.error`
