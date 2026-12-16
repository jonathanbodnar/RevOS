# Payments

RevOS charges cards through **Premier Wellness's Fortis merchant account** and
runs its own subscription and installment billing. How Fortis is called, the
billing rules and the stored-credential flags are in [`fortis.md`](./fortis.md).
This page covers the payment concepts, fees and failed charges, then the
history behind records from before Dec 2026.

RevOS owns the `Customer → Clinic` mapping (the merchant account is shared by
every clinic). **Card PANs never touch RevOS**: Fortis Elements tokenizes them
in the browser and the server only ever sees the token (account vault) id.

Core files: `src/lib/payments.ts` (wrapping `src/lib/fortis.ts`),
`src/lib/billing.ts`, `src/lib/master-link.ts`, `src/lib/failed-charge.ts`,
`src/lib/notify.ts`, `src/lib/fees.ts`, `src/lib/charge-record.ts`, and the
payment routes under `src/app/api/clinic/**` and `src/app/api/public/**`.

`src/lib/payment-method-dedupe.ts` validates customer/card scalars at runtime
before querying or changing default cards. Re-vaulting the same card updates
its existing row and expiry.

The customer profile's **Transactions** table displays the recorded payment
method as `Card •••• 4242` (or `Bank •••• 6789` for ACH), matching the clinic
charges and admin transactions views. It follows each charge's own
`paymentMethod` relation, including inactive cards, rather than the customer's
current default. A missing relation displays `—`; it does not infer a card for
historical transactions whose payment method was not recorded.

## Payment concepts

| Concept | What it is | Files |
| --- | --- | --- |
| **Charge** | Immediate debit of a saved card (Fortis sale by token). Manual charges enforce ≥ $0.50 and add the 3.9% + $0.39 fee. Declines recorded via `recordFailedCharge`. | `api/clinic/customers/[id]/charges/route.ts` |
| **Refund** | Full/partial reversal of a charge by its Fortis transaction id; caps at the remaining refundable balance; tracks `refundedCents`. Cannot refund a hold. Super-admin gated. A charge with no Fortis id on record is refunded in the Fortis portal. | `api/clinic/charges/[id]/refund/route.ts` |
| **Subscription** | Recurring billing; RevOS's billing cron charges each period (`processor = "fortis"`). On-saved-card mode charges cycle 1 now (unless trial/future start). | `api/clinic/customers/[id]/subscriptions/route.ts`, `subscriptions/[id]/*`, `src/lib/billing.ts` |
| **Payment schedule (installments)** | Fixed set of dated payments in `PaymentSchedule.paymentsJson`, charged by the billing cron; `completed` when fully paid. | `api/clinic/schedules/[id]/*`, `src/lib/billing.ts` |
| **Hold (auth/capture/void)** | Fortis auth-only reserves funds (`status:authorized`, CC only, ~7-day window). Capture → `paid` (optional partial); void → `voided`. | `api/clinic/customers/[id]/holds/**` |
| **Payment link** | RevOS's own `/pay/<token>` page: one-time (24 h) or reusable links that never flip to `completed`. | `api/public/payment-link/[token]/route.ts` |
| **Save-card link** | Vault a card with no charge via a `save_card` session; saved as new default. | `api/public/save-card/[token]/route.ts`, `api/clinic/customers/[id]/save-card-link/route.ts` |
| **Master link** | One reusable global link where the *payer* chooses amounts: a down payment (optionally split 50/50, second dated payment) + optional fixed **$250/mo** subscription starting on a chosen date (default +30 days). Care-credit amounts are logged, never charged. | `src/lib/master-link.ts`, `master` branch of `api/public/payment-link/[token]/route.ts` |

A global link opened without `?c=<clinicId>` stores its customer, charges and subscription with **no clinic** (for a returning patient, only the new charges/subscription). Every clinic page and refund/cancel route is clinic-scoped, so those records are unreachable until a super admin assigns a clinic from `/admin/transactions`, `/admin/subscriptions` or `/admin/customers` (they show as *unassigned*).

### Charge / hold state machine

```mermaid
stateDiagram-v2
    [*] --> paid: sale approved
    [*] --> pending: ACH charge (settles in 3-5 days)
    [*] --> authorized: auth-only hold
    [*] --> failed: decline (recordFailedCharge)
    authorized --> paid: capture (full/partial)
    authorized --> voided: void
    paid --> refunded: refund (full)
    paid --> paid: partial refund (refundedCents grows)
```

## Fees (`src/lib/fees.ts`)

`calcFee(base) = round(base × 3.9%) + 39¢`; total = base + fee. Applied on top of
the clinic's base price so the **customer** bears it — on one-time charges,
setup fees, each subscription cycle, each installment, and master-link payments.
This customer-facing fee is **RevOS revenue** (see [`reporting.md`](./reporting.md)).

## Failed charges & notifications

- `recordFailedCharge()` (`failed-charge.ts`) persists declines as
  `status:"failed"`, keyed `failed:<id>` in `lunarpayChargeId` (the column kept
  its old name). Revenue aggregates only count `paid`/`pending`/`refunded`, so
  failures never inflate revenue. Never throws.
- `notifyFailedPayment()` (`notify.ts`) sends the failed-payment alert to Slack
  (`SLACK_BOT_TOKEN` + `SLACK_ALERT_CHANNEL`) or POSTs a `payment.failed`
  payload to `FAILED_PAYMENT_WEBHOOK_URL` (e.g. Zapier), with a 5s timeout;
  skipped when neither is set.

## History: LunarPay (before Dec 2026)

Until Dec 2026, RevOS charged through **LunarPay**, a payment platform that sat
in front of the same Fortis account and ran the subscription and installment
schedules itself; RevOS mirrored its state from webhooks and a nightly
reconciler. After the Dec 14 2026 LunarPay leak, every active subscription and
every payment plan with something left to charge moved to RevOS's own billing
(processor `"fortis"`), and a list check confirmed LunarPay bills nothing. The
LunarPay client, its webhook (`/api/webhooks/lunarpay`, `/webhooks/lunarpay`),
the reconcilers and their cron, the admin LunarPay routes, the move tooling and
the `LUNARPAY_*` variables were then removed. LunarPay bills nothing for RevOS.

What's left in the data, and why:

| Where | What it holds |
| --- | --- |
| `Charge.lunarpayChargeId` | LunarPay's charge id for charges it recorded. Also the key for synthetic rows: `failed:<id>` declines (still written today) and `recon:sub:…` / `recon:schedule:…` placeholders the old reconciler made for renewals it knew were paid but never got a webhook for. |
| `Charge.fortisTransactionId` | Filled in for LunarPay-era charges by the one-time backfill (see [`fortis.md`](./fortis.md#the-fortis-id-backfill)), so refunds work without LunarPay. Rows it couldn't fill (and the `recon:` placeholders) are refunded in the Fortis portal. |
| `Subscription.lunarpaySubscriptionId`, `PaymentSchedule.lunarpayScheduleId`, `PaymentMethod.lunarpayPaymentMethodId` / `lunarpayCustomerId`, `Customer.lunarpayCustomerId`, `CheckoutSession.lunarpaySessionId` | LunarPay's ids for rows created before the move. Read by nothing; kept as history. |
| `processor` on `Subscription` / `PaymentSchedule` | `"fortis"`: RevOS bills it. `"lunarpay"` / `"moving"`: a row from before the move that never moved; nobody bills it. It can be cancelled like any other row (the cancel routes and the inactive-patient cancel just mark it cancelled), but not rescheduled or given a new card: restart it instead. Admin → Fortis billing lists any that are still active. The column's default stays `"lunarpay"` on purpose: every create path sets `"fortis"`, and a row nobody labelled is never billed. |
| Descriptions `"… (reconciled YYYY-MM-DD)"` | Installments the old schedule reconciler recorded; reporting reads the date like `(scheduled …)`. |
| `PaymentSchedule.paymentsJson` item ids `lp<id>` | Items copied from LunarPay when a plan moved; prefixed so they never collide with RevOS's own. |
