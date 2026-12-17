# Reporting & Revenue Share

RevOS earns money two ways on top of raw payments, and splits each payment with
the clinic. The reporting center computes, per period, how much RevOS keeps and
the **running balance RevOS owes each clinic**.

Core files: `src/lib/reporting.ts`, `src/lib/fees.ts`, `src/lib/implementor.ts`,
`src/app/admin/reports/*`. All money is integer cents.

## The two fees

1. **Customer-facing fee** — the 3.9% + $0.39 added on top of the clinic's base
   price and baked into every stored charge amount. **This is RevOS revenue.**
   Recovered from a gross amount by `reverseFee()`.
2. **Processing cost** — RevOS books a *second* 3.9% + $0.39 on the gross (the same model as the customer fee; until Dec 2026 this was LunarPay's fee to RevOS).
   **This is a RevOS cost**: `processingCostCents(gross) = round(gross×0.039) + 39`.

`reverseFee(total)` inverts `calcFee`: estimates `base = round((total−39)/1.039)`
then probes ±2¢ so `reverseFee(calcFee(x).total) === x` exactly, returning
`{ baseCents, feeCents }`.

## Per-clinic config (`Clinic` model)

| Field | Default | Meaning |
| --- | --- | --- |
| `revosDownPaymentSharePct` | `50` | RevOS's % of the **post-fee base** for down payments *and* care credits (clamped 0–100). |
| `revosRecurringShareCents` | `7500` ($75) | Flat amount RevOS takes per recurring cycle; clinic keeps the rest. |
| `implementorFeeCents` | `14000` ($140) | Default implementor commission per down payment. **Note:** the reporting page uses the linked `Implementor.commissionCents`, not this field. |

## Transaction economics (`reporting.ts`)

For a **down payment** of gross `g` (`downPaymentEconomics`):
```
{ base, fee } = reverseFee(g)
processingCost = processingCostCents(g)
pct           = clamp(revosDownPaymentSharePct, 0, 100)
revosShare    = round(base × pct / 100)
clinicShare   = base − revosShare
```
Headline split stays clean: `revosProfit = revosShare`, `clinicProfit = clinicShare`.
Commission, fee residual, and advanced costs affect only the aggregate RevOS NET.

For a **recurring** charge of gross `g` (`recurringEconomics`):
```
{ base, fee } = reverseFee(g)
revosShare    = min(base, revosRecurringShareCents)
clinicShare   = base − revosShare
```

For a **care credit** of raw `a` (`careCreditEconomics`) — no card, so **no fee**:
```
revosShare  = round(a × revosDownPaymentSharePct / 100)
clinicShare = a − revosShare
```
Because the clinic already holds this cash, RevOS's share is money the clinic
**owes RevOS**.

## Charge classification

A charge counts as **recurring** iff its `description` matches
`/subscription renewal/i` — the exact marker the billing run writes
(`RENEWAL_DESCRIPTION` in `src/lib/billing.ts`; older renewals carry the same
text). Everything else is a **down payment**. Keep it in sync with `reports/page.tsx`.

## The clinic-balance formula (key deliverable)

Per clinic, within the selected period, the reporting page reads the clinic
ledger payout runs, clinic earnings and the clinic API share
(`src/lib/payouts/ledger.ts`, see [`payouts.md`](./payouts.md)): a settled
period is its run's lines as paid, a payment counts for the clinic the
patient paid at (or whose run paid it), never just where they are now
(outside payments too), and a refund counts in the month it was made:

```
balanceDue =
    Σ clinicShare(down-payment charges)     // base − round(base × pct/100)
  + Σ clinicShare(recurring charges)         // base − min(base, revosRecurringShareCents)
  − Σ implementor commissions                // per sale, taken from the clinic's due
  − Σ revosShare(care credits + cash, Cherry, PatientNow, other)  // clinic owes this
  − Σ Automations tier fees                  // $300/month while it's on
  − Σ ClinicPayout.amountCents               // already remitted
  + Σ ClinicInvoicePayment.amountCents       // the clinic paid RevOS back
```

There's exactly one commission per patient, on the patient's first payment that
isn't a renewal (Care Credit and sales paid at the clinic included), never one
per installment; the headline commission total and each patient's clinic
profit take it from the same ledger, so they match what runs docked. JB, Dec 15 2026: the implementor commission comes out of what's due to the
clinic. A $1,500 sale is $750 / $750 and the clinic is due $610. So the base
splits into clinic due + RevOS share + commission, and the commission is no
longer subtracted from RevOS NET. Processing-fee residual and advanced costs
still only affect RevOS NET; the Automations fee adds to it.

```mermaid
flowchart TD
    C1[Down-payment charges] -->|clinicShare| BAL[clinicCollectedShare]
    C2[Recurring charges] -->|clinicShare| BAL
    CC[Care credits] -->|revosShare owed| SUB1[- careCreditRevosTake]
    PO[Clinic payouts] --> SUB2[- payouts]
    BAL --> RESULT[balanceDue]
    SUB1 --> RESULT
    SUB2 --> RESULT
```

## Aggregate RevOS NET (for contrast)

```
revosShareTotal = revosDownShare + revosRecurringShare + careCreditRevosShare + outsideRevosShare
feeResidual     = processingFeeRevenue + recurringProcessingFee
                  − processingCost − recurringProcessingCost
revosNet        = revosShareTotal + feeResidual + automationsFees − advancedCosts
```

Failed charges (`status:"failed"`) are surfaced as a **risk metric only** and are
never counted as revenue.

## Period presets (`resolvePeriod`)

`mtd`, `last_month`, `ytd`, `range` (custom, day-bounded), `all` (unbounded),
in **Central** days and months whatever the server's time zone (9 PM Central
on Nov 30 is still November). A custom range takes real days from 2000 to
2100; anything else is ignored. Each view logs `ui.admin_reports.view` with
the filters. Revenue counts each charge as it stood at the
period's end, and a refund made later counts in the month it was made (from
the refund audit rows), so a closed month's numbers don't change after the
fact.

## Reporting UI (`src/app/admin/reports/*`)

| File | Role |
| --- | --- |
| `page.tsx` | Server component: pulls charges (`paid`/`refunded`), advanced costs, care credits, payouts for the period; computes all economics + clinic balances; renders cards, breakdowns, per-patient table, clinic-balance table; builds CSV. |
| `report-actions.tsx` | Save/load/delete saved reports; download CSV (Blob); download PDF (`window.print`). |
| `reports-filters.tsx` | Preset / date / clinic / implementor filters. |
| `advanced-cost-form.tsx` + `delete-cost-button.tsx` | Create / delete advanced costs. |
| `clinic-payout-form.tsx` + `delete-payout-button.tsx` | Create / delete payouts logged by hand. Refused for a clinic on or after its first payout run's start (settle the run instead); a run's payout shows its run, an imported one says so, and neither can be deleted here. |

## Implementor attribution (`src/lib/implementor.ts`)

`resolveOrCreateImplementorByName(name)`: trims, rejects empty / >120 chars,
case-insensitively finds an existing implementor or creates a new one. Lets the
`?implementor=<name>` payment-link tag attribute a customer before the
implementor is set up in admin. Each attributed down payment pays that
implementor `commissionCents` (a RevOS-NET cost).
