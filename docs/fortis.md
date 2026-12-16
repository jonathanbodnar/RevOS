# Payments: Fortis direct (since Dec 2026)

Premier Wellness's money moves through its own Fortis merchant account. RevOS
talks to Fortis directly (`src/lib/fortis.ts`, wrapped by `src/lib/payments.ts`)
and runs its own subscription and installment billing (`src/lib/billing.ts`).
Before Dec 2026, LunarPay sat in between and ran the schedules; it's being shut
down after the Dec 14 LunarPay leak.

## What happens where

| Thing | How |
| --- | --- |
| Card form | Fortis Elements, from a **tokenization** intention (`payments.cardFormToken`). Fortis saves the card; nothing is charged in the browser. |
| Saving a card | The page sends the token (vault) id; the server reads it back with `GET /v1/tokens/{id}` and saves last four / expiry from Fortis, never the browser (`PaymentMethod.fortisAccountVaultId`). |
| Charging | `POST /v1/transactions/cc/sale/token`, amount always from the server. Every charge carries `transaction_api_id = rev-<ref>` so a lost answer can be looked up. |
| Stored-credential flags | `initiation_type` / `recurring_flag` by `ChargeKind`: patient paying once C101/no, first of a subscription C103/yes, first installment C104/installment, staff charge M101/no, renewal M103/yes, installment M104/installment. If Fortis 412s the flags, the charge is resent once without them (as LunarPay did for years). |
| Holds | auth-only by token → `PATCH .../auth-complete` (reason 1000/1001) or `PATCH .../void` (reason 1200). |
| Refunds | `PATCH /v1/transactions/{id}/refund` with `transaction_amount`. A full refund Fortis refuses (not settled yet) is voided instead. Charges from LunarPay days without a Fortis id are refunded in the Fortis portal. |
| Subscriptions / plans | Rows in RevOS with `processor = "fortis"`. The daily billing cron charges what's due. |
| Invoices / one-time links | RevOS's own `/pay/<token>` page (single use, 24 h), not a hosted checkout. |

## Billing rules (`src/lib/billing.ts`)

- **Twice daily**: 02:00 UTC (8 PM Central, LunarPay's old time) and a 15:00 UTC catch-up (`.github/workflows/billing-cron.yml` → `GET /api/cron/billing`, `CRON_SECRET`, in ≤60 s batches the workflow repeats). `?dryRun=1` lists what's due.
- **Never twice.** Each period writes a `BillingAttempt` (unique on kind + target + period + attempt) **before** Fortis is called. Overlapping runs, crashes and reruns hit that key and skip.
- **Declines** (JB's retry ladder, the same as Aligned's: Dec 11, plus the +30 try on Dec 15; `RETRY_LADDER_DAYS`): each decline goes to collections (a failed Charge row + the failed-payment alert). A declined renewal is tried again 3, 7, 14 and 30 days after its original due date (same period), so 5 tries in all; if the last try is declined too, the subscription is cancelled (`cancelReason = auto_failed`). A paid try moves on one period from the original due date, unless it was paid late and the next regular date has passed or is under 7 days away: then the billing day moves to the payment day and the next charge is one period after the payment (JB, Dec 15, same as Aligned; `nextAfterPaid`). E.g. due Feb 1, paid on the day-30 try Mar 3 → next Apr 3, then the 3rd monthly; due Feb 1, paid Feb 4 → Mar 1. A late payment never brings a catch-up charge right behind it, and no month goes unbilled. Subscriptions people cancelled themselves are never touched. Installments aren't retried. If staff collect a declined renewal by hand, reschedule the subscription's next date too, or the next retry charges that period again. (LunarPay retried nightly and cancelled on the 4th night.)
- **No answer** (timeout / 5xx): the attempt is `unknown` and blocks that period. The next run looks the charge up by its `transaction_api_id`; if Fortis approved it, it's recorded and settled. If Fortis has no record, it stays blocked for a person (the run reports `ok: false`, so the workflow fails and emails).
- **Fortis setup errors** (401/403/406, not configured): the run stops before charging anyone else.
- A subscription that fell behind is charged one period and moved to its next future date; it's never back-billed.

## Moving off LunarPay (Admin → Fortis move)

1. **Link cards.** Cards saved through LunarPay live at Fortis already; RevOS matches each to its vault (same last four + expiry, and the same holder name or the vault contact's email). Only a single clear match is linked. Dry run first.
2. **Move billing**, in batches. For each subscription / plan LunarPay still bills: claim it (`processor = "moving"`: nobody bills it), cancel at LunarPay, read it back and confirm `cancelled`, then `processor = "fortis"` with LunarPay's next date. Anything due within 2 days is skipped and moved on a later run. A cancel LunarPay can't confirm stays `moving` (nobody bills it) until someone checks.
3. **Check:** "What billing would charge now" and "Scan for unmatched payments" (Fortis vs RevOS both ways, plus anything made outside RevOS/LunarPay, e.g. the Fortis portal).

While rows remain at LunarPay, its webhook still records what LunarPay charges, but never changes a row that has moved. When nothing is left at LunarPay, remove `src/lib/lunarpay.ts`, the webhook, the reconcilers and the `LUNARPAY_*` variables.

### Before removing LunarPay: backfill Fortis ids (one time)

Refunds, hold captures and voids, and the payment scan use `Charge.fortisTransactionId`. Charges LunarPay recorded usually have only LunarPay's id (`lunarpayChargeId`). The **Backfill Fortis ids** workflow (`.github/workflows/backfill-fortis-ids.yml` → `POST /api/cron/backfill-fortis-ids?dryRun=1|0&limit=N&cursor=…`, `CRON_SECRET`; `src/lib/fortis-id-backfill.ts`) fills them in while LunarPay still answers:

1. For each Charge with a numeric `lunarpayChargeId` and no `fortisTransactionId` (`failed:…` and `recon:…` placeholders and declines are skipped), read LunarPay's `GET /api/v1/charges/{id}` for its `fortisTransactionId`.
   **Installment fallback**, when the charge has none: the patient's plans (RevOS rows with a `lunarpayScheduleId`), each read once with `GET /api/v1/payment-schedules/{id}`. Each `payments[]` item has `transactionId`, LunarPay's own transaction id for that payment (its numeric Transaction id, as a string). That's the same id LunarPay's `payment.succeeded` webhook sent as `transaction_id` and RevOS stored as `lunarpayChargeId`. The item whose `transactionId` equals the row's `lunarpayChargeId` exactly supplies its `fortisTransactionId`.
2. Check it at Fortis (`GET /v1/transactions/{id}`). It must match on all of these:
   - **status:** approved; voided only for a row RevOS shows refunded or voided; auth-only only for an open hold;
   - **amount:** the same as the row;
   - **date:** `created_ts` within 2 days of the row's `createdAt` (no time at Fortis is a mismatch);
   - **card:** the same last four as the row's card, whenever both sides know it.

   Many charges share an amount ($260.14), so amount alone isn't enough. A mismatch (`amount_mismatch`, `date_mismatch`, `card_mismatch`, `not_approved`, `status_mismatch`) is reported and never written.
3. Write it only where the row still has none, and only if no other row has that id. Nothing is ever overwritten. Each write gets its own `fortis_backfill.write` audit row (target = the charge id, metadata `{ fortisTransactionId }`, no patient data) and is listed in the answer's `written`. To undo a bad one, set that charge's `fortisTransactionId` back to null.

**How to run it**
- Run with **dry run** first, then for real. Each batch writes one `fortis_backfill.batch` (or `.dry_run`) audit row with counts only.
- The run prints the rows it couldn't fill and why (`no_fortis_id`, `date_mismatch`, …); those stay refundable only in the Fortis portal. It also prints every write (charge id, Fortis id).
- A batch starts no new row after about 55 s and answers `stoppedEarly: "time"` with the cursor to continue from. Each LunarPay call gives up after 15 s (`lunarpay_error` for that row).
- A 503 means LunarPay or Fortis refused our credentials or is rate limiting us (429). It answers with the cursor after the last finished row and the writes made so far; nothing after that was touched, and the workflow prints the resume cursor.
- Errors never echo the processor's or the database's own message.
- It's safe to run again: rows already filled no longer match.

**Merge the LunarPay removal only after a real run finishes.**

## Environment

`FORTIS_DEVELOPER_ID`, `FORTIS_USER_ID`, `FORTIS_USER_API_KEY`, `FORTIS_LOCATION_ID` (required); `FORTIS_PRODUCT_TRANSACTION_ID` (optional; the location default otherwise); `FORTIS_BASE_URL` (sandbox: `https://api.sandbox.fortis.tech/v1`); `NEXT_PUBLIC_FORTIS_ENVIRONMENT` and `NEXT_PUBLIC_FORTIS_ELEMENTS_URL` for the card form.

## Open questions for Fortis

- Does v1 enforce a unique `transaction_api_id`?
- Do renewals on cards vaulted through LunarPay need a network transaction reference (the v1 spec has no field for it)?
- Rate limits.

## Telemetry

`ui.admin_fortis_move.view` / `.run` / `.error`; `billing.cron` (and `.dry_run`); `billing.subscription.<outcome>` and `billing.installment.<outcome>` per charge; `billing.attempt.resolved_paid`; `fortis_move.link_cards`, `fortis_move.subscription`, `fortis_move.schedule`, `fortis_move.run`, `fortis_move.scan` (each with `.dry_run` where it applies); `fortis_backfill.batch` (and `.dry_run`), counts; `fortis_backfill.write`, one per write (charge id + Fortis id). Ids and counts only.
