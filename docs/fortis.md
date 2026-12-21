# Payments: Fortis direct (since Dec 2026)

Premier Wellness's money moves through its own Fortis merchant account. RevOS
talks to Fortis directly (`src/lib/fortis.ts`, wrapped by `src/lib/payments.ts`)
and runs its own subscription and installment billing (`src/lib/billing.ts`).
Nothing else bills RevOS's patients. Before Dec 2026 LunarPay sat in between and
ran the schedules; see [the history](#history-the-move-off-lunarpay-dec-2026).

## What happens where

| Thing | How |
| --- | --- |
| Card form | Fortis Elements, from a **tokenization** intention (`payments.cardFormToken`). Fortis saves the card; nothing is charged in the browser. |
| Saving a card | The page sends the token (vault) id; the server reads it back with `GET /v1/tokens/{id}` and saves last four / expiry from Fortis, never the browser (`PaymentMethod.fortisAccountVaultId`). |
| Charging | `POST /v1/transactions/cc/sale/token`, amount always from the server. Every charge carries `transaction_api_id = rev-<ref>` so a lost answer can be looked up. |
| Stored-credential flags | `initiation_type` / `recurring_flag` by `ChargeKind`: patient paying once C101/no, first of a subscription C103/yes, first installment C104/installment, staff charge M101/no, renewal M103/yes, installment M104/installment. If Fortis 412s the flags, the charge is resent once without them (as the old processor did for years). |
| Holds | auth-only by token → `PATCH .../auth-complete` (reason 1000/1001) or `PATCH .../void` (reason 1200). |
| Refunds | `PATCH /v1/transactions/{id}/refund` with `transaction_amount`. A full refund Fortis refuses (not settled yet) is voided instead. A charge from before Dec 2026 that still has no Fortis id (see the backfill below) is refunded in the Fortis portal. |
| Subscriptions / plans | Rows in RevOS with `processor = "fortis"`. The daily billing cron charges what's due. Any other processor value is a row from before Dec 2026 that never moved: nobody bills it ([`payments.md`](./payments.md#history-lunarpay-before-dec-2026)). |
| Invoices / one-time links | RevOS's own `/pay/<token>` page (single use, 24 h), not a hosted checkout. |

## Billing rules (`src/lib/billing.ts`)

- **Twice daily**: 02:00 UTC (8 PM Central, the old processor's time) and a 15:00 UTC catch-up (`.github/workflows/billing-cron.yml` → `GET /api/cron/billing`, `CRON_SECRET`, in ≤60 s batches the workflow repeats). `?dryRun=1` lists what's due.
- **Never twice.** Each period writes a `BillingAttempt` (unique on kind + target + period + attempt) **before** Fortis is called. Overlapping runs, crashes and reruns hit that key and skip.
- **Declines** (JB's retry ladder, the same as Aligned's: Dec 11, plus the +30 try on Dec 15; `RETRY_LADDER_DAYS`): each decline goes to collections (a failed Charge row + the failed-payment alert). A declined renewal is tried again 3, 7, 14 and 30 days after its original due date (same period), so 5 tries in all; if the last try is declined too, the subscription is cancelled (`cancelReason = auto_failed`). A paid try moves on one period from the original due date, unless it was paid late and the next regular date has passed or is under 7 days away: then the billing day moves to the payment day and the next charge is one period after the payment (JB, Dec 15, same as Aligned; `nextAfterPaid`). E.g. due Feb 1, paid on the day-30 try Mar 3 → next Apr 3, then the 3rd monthly; due Feb 1, paid Feb 4 → Mar 1. A late payment never brings a catch-up charge right behind it, and no month goes unbilled. Subscriptions people cancelled themselves are never touched. Installments aren't retried. If staff collect a declined renewal by hand, reschedule the subscription's next date too, or the next retry charges that period again. (Before Dec 2026, LunarPay retried nightly and cancelled on the 4th night.)
- **No answer** (timeout / 5xx): the attempt is `unknown` and blocks that period. The next run looks the charge up by its `transaction_api_id`; if Fortis approved it, it's recorded and settled. If Fortis has no record, it stays blocked for a person (the run reports `ok: false`, so the workflow fails and emails).
- **Fortis setup errors** (401/403/406, not configured): the run stops before charging anyone else.
- A subscription that fell behind is charged one period and moved to its next future date; it's never back-billed.

## Admin → Fortis billing (`/admin/fortis`, super admins)

- **Status:** subscriptions and plans RevOS bills, active rows billed by nobody (from before Dec 2026, never moved; each opens its patient, in the patient's clinic, to cancel or restart it), cards linked to Fortis, active subscriptions on an unlinked card, the last billing run.
- **Needs a person:** charges that got no answer from Fortis ("Fortis charged it…" with the transaction id, checked at Fortis first, or "Not charged", only when Fortis has no such charge) and checkouts that couldn't be confirmed.
- **Link saved cards:** cards saved before Dec 2026 already live at Fortis; RevOS matches each unlinked one to its token (same last four + expiry, and the same holder name or the token contact's email). Only a single clear match is linked. Dry run first.
- **Check:** "What billing would charge now" and "Scan for unmatched payments" (Fortis vs RevOS both ways, plus anything made outside RevOS, e.g. the Fortis portal). Each row the scan lists says which fix applies (see "Unmatched payments" below).

## History: the move off LunarPay (Dec 2026)

After the Dec 14 2026 LunarPay leak, Admin → Fortis move linked every saved card to its Fortis token, then moved each subscription and plan LunarPay billed: claim it (`processor = "moving"`), cancel it at LunarPay and read the cancel back, then `processor = "fortis"` from LunarPay's next date (GitHub workflows "Fortis move one" / "Fortis move all" did the same without a browser). By Dec 16 all 98 active subscriptions and every plan with something left to charge had moved, and a list check confirmed LunarPay bills nothing. One inert plan kept `processor = "lunarpay"` (its only installment declined in September; nothing pending); it can be cancelled like any other row.

### The Fortis id backfill

Refunds, hold captures and voids, and the payment scan use `Charge.fortisTransactionId`; charges LunarPay recorded usually had only LunarPay's id (`lunarpayChargeId`). Before LunarPay's client was removed, the one-time **Backfill Fortis ids** workflow (`POST /api/cron/backfill-fortis-ids`) read each numeric `lunarpayChargeId`'s Fortis transaction id from LunarPay. The source was `GET /api/v1/charges/{id}`; for an installment it was the plan's payment whose `transactionId` (LunarPay's charge id) equalled the row's `lunarpayChargeId`.

It checked each id at Fortis (`GET /v1/transactions/{id}`):
- approved;
- the same amount;
- made within 2 days of the row's `createdAt`;
- the same card last four, when both sides knew it.

It wrote the id only where the row had none.

**Audit trail:**
- each write is a `fortis_backfill.write` audit row (target = the charge, metadata `{ fortisTransactionId }`);
- to undo one, set that charge's `fortisTransactionId` back to null;
- the batches are the `fortis_backfill.batch` rows.

Rows it couldn't fill, and the `failed:` / `recon:` placeholders, have no Fortis id on record: refund those in the Fortis portal.

### Removed with LunarPay

`src/lib/lunarpay.ts`; the webhook (`/api/webhooks/lunarpay` and its `/webhooks/lunarpay` alias); the reconcilers (`subscription-reconcile.ts`, `payment-schedule-reconcile.ts`), `/api/cron/reconcile-subscriptions` and its step in the nightly workflow (now `nightly-cron.yml`: KPIs and retention only) and `vercel.json`; `/api/admin/lunarpay/*`; the move tooling (`/api/cron/fortis-move-one`, the move workflows, the page's move and re-check actions, and the move functions in `src/lib/fortis-migration.ts`); the backfill route and workflow; and the `LUNARPAY_*` variables. What stays in the data is listed in [`payments.md`](./payments.md#history-lunarpay-before-dec-2026).

## Environment

`FORTIS_DEVELOPER_ID`, `FORTIS_USER_ID`, `FORTIS_USER_API_KEY`, `FORTIS_LOCATION_ID` (required); `FORTIS_PRODUCT_TRANSACTION_ID` (optional; the location default otherwise); `FORTIS_BASE_URL` (sandbox: `https://api.sandbox.fortis.tech/v1`); `NEXT_PUBLIC_FORTIS_ENVIRONMENT` and `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` for the card form.

## Open questions for Fortis

- Does v1 enforce a unique `transaction_api_id`?
- Do renewals on cards vaulted before Dec 2026 need a network transaction reference (the v1 spec has no field for it)?
- Rate limits.


## Unmatched payments

`src/lib/payment-scan.ts` compares Fortis and RevOS for a date range; `src/lib/payment-fix.ts` holds the fixes. Fortis is the truth. Each fix checks the transaction there first and refuses anything that doesn't fit or could fit more than one way. It writes its change and one `fortis_scan.*` audit row in one transaction, guarded on what it read, so a fix can be undone exactly and two people can't both apply it.

| List | Meaning | Fix |
| --- | --- | --- |
| In Fortis, not in RevOS | An approved sale no charge records (a hold, 102, is listed but is never a payment) | **Record on patient** (as a sale, renewal or installment, dated when Fortis made it; its refunds are then recorded one by one), or **Not a patient payment** (a `FortisTxnNote` with why) |
| Linkable | A row from LunarPay days with no Fortis id that is provably one sale: same amount, a day either side, the patient's own card (a saved card with that Fortis token is theirs, and the last fours agree when both are known), and no other pairing possible either way | **Link** (sets `fortisTransactionId`) |
| Duplicate placeholders | A `recon:` row from the old LunarPay reconciler for a payment a real charge (Fortis-backed, paid, never refunded, not behind another placeholder) already records: for an installment, that plan names the charge for the item; for a renewal, same patient and amount within 3 days | **Remove duplicate**: also checks Fortis has no unrecorded sale of that amount within 3 days, and only removes a plain paid row on no payout, payroll, billing or fee row. The audit row keeps every field |
| In RevOS, not in Fortis | Any other paid row with no money behind it | By hand |
| Refunds not in RevOS | A Fortis refund no charge shows. Fortis doesn't link a refund to its sale; the card token does. Only the newest sale on that card before the refund counts | **Record refund** when that sale's charge is in RevOS and has room; otherwise a person decides |
| Explained | Sales marked as not patient payments, and the refunds on the same card that refund them (up to the sale's amount) | **Remove note** |

Payments recorded by hand (cash, Care Credit and other outside payments) are `OutsidePayment` rows, not charges, so the scan never lists them. A refund recorded from the scan is dated when Fortis made it in payouts and reports (`refundedAt`).

The **Fix unmatched payments** workflow (`POST /api/cron/fix-unmatched`, `CRON_SECRET`) runs link and remove duplicate, and explains the sale ids a person names in the run. It never records a sale or a refund: those need a person. Run it dry first, a month at a time. The fixes stop starting after 60 s (`stoppedEarly`), and a re-run continues. Every run writes a `fortis_scan.run` row, with each refusal and why, even when it fails part way.

## Telemetry

Admin → Fortis billing: `ui.admin_fortis_move.view` (with `notBilledSubs` / `notBilledPlans` / `unknownAttempts`), `.run` (detail = action), `.error`, `.open_patient` (a not-billed row's patient opened), `.fix` (detail = the fix), `.dismiss` (a fix prompt cancelled). Billing: `billing.cron` (and `.dry_run`); `billing.subscription.<outcome>` and `billing.installment.<outcome>` per charge; `billing.attempt.resolved_paid`. Page actions: `fortis_move.link_cards` (and `.dry_run`), `fortis_move.resolve_attempt`, `fortis_move.scan`. Scan fixes: `fortis_scan.link`, `.remove_duplicate`, `.record`, `.record_refund`, `.explain`, `.unexplain`, `.refused` (why), and `fortis_scan.run` per workflow run (counts before and after). A swap-card or reschedule refused for a row RevOS doesn't bill: `subscription.swap_card.failed`, `subscription.reschedule.failed` or `installment_schedule.reschedule.failed` with `stage: "not_billed_by_revos"` and the row's `processor`. History (no longer written): `fortis_move.subscription`, `fortis_move.schedule`, `fortis_move.run`, `fortis_move.lunarpay_only_cancel`, `fortis_backfill.batch`, `fortis_backfill.write` (one per backfilled charge: which Fortis id it got). Ids and counts only.
