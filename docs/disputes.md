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

## What it doesn't do (yet)

A dispute changes no payment, plan or payout. It does one thing: the win-back
flow never takes up a patient with any dispute. Their enrolment is recorded as
stopped with reason `disputed`, and no text is sent. These wait on a decision:

- holding billing on a disputed card or patient. Use `hasOpenDispute()` in
  `src/lib/disputes/queries.ts`;
- counting lost chargebacks in revenue, payouts and the clinic's share;
- a recurring-billing authorization on the pay page, which is the evidence
  "cancelled recurring" disputes need.

## Running it

- **Cron:** `.github/workflows/disputes-sync.yml` runs at :17 every 6 hours
  and calls `GET /api/cron/disputes-sync` with `Authorization: Bearer
  $CRON_SECRET`. It reads Fortis only. It stops starting work after 50 s
  (`more: true`) and the workflow calls it again. Every run is safe to repeat.
- **SQL:** `prisma/sql/2026-12-disputes.sql` adds one new table. Apply it (production AND Dev; the patient page and the flows read it)
  before deploying.

## Records

- **Audit:**
  - `dispute.received`: a new case.
  - `dispute.status_changed`: from and to.
  - `dispute.alert`: each Slack post and whether Slack accepted it. A refused
    post is tried again on the next run.
  - `dispute.handled`: the length of the note, not its text.
  - `disputes.sync`: each run's counts.
  - `flow.winback.stopped` with `reason: disputed`.
- **Views:**
  - `ui.admin_disputes.view`, with the filter and counts.
  - `ui.patient.dispute_banner.view`, with the number of cases and open ones.
- **Taps:**
  - `ui.disputes.open_patient`
  - `ui.disputes.handle`: open, save, save_again or cancel.
  - `ui.disputes.filter`
  - `ui.disputes.error`
