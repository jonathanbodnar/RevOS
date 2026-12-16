# Glossary

Domain vocabulary used throughout RevOS. See linked docs for detail.

| Term | Meaning |
| --- | --- |
| **RevOS** | The platform operator (the super-admin company) that onboards clinics and takes a revenue share. |
| **Super admin** | `Role.SUPER_ADMIN`. Global access; can create clinics, run reports, and impersonate any clinic. |
| **Clinic** | A tenant. Manages its own customers and billing. Has revenue-share config. |
| **Clinic admin** | `Role.CLINIC_ADMIN`. Scoped to one clinic's workspace. |
| **Front desk** | `Role.FRONT_DESK`. At their clinic, takes payment: adds a card, a one-time charge, holds, the save-card link. No refunds, plans or settings. See [auth](./auth-and-tenancy.md#the-front-desk). |
| **Impersonation** | A super admin scoping into a clinic to operate as if a clinic admin; `effectiveClinicId` is set, `originalRole` stays `SUPER_ADMIN`. Audit-logged. See [auth](./auth-and-tenancy.md). |
| **Customer** | A patient. Belongs to one clinic. No login. |
| **Implementor** | A salesperson credited for closing a down payment; earns `commissionCents`. Attributed via `?implementor=<name>` link tag or manually. An `IMPLEMENTOR` login (linked by `User.implementorId`) fills in the daily flash report. |
| **Daily flash report** | The implementor's end-of-day report of each consult (Sold / Not sold / NQ / Push, down payment, method, signed RPA) at `/flash`; replaced a paper form. See [flash report](./flash-report.md). |
| **NQ / Push** | On the flash report: not qualified / the consult moved to another day. |
| **Close ratio** | Sold ÷ consults on a flash report. The goal is 75%+; 50% or less is a problem. |
| **RMR** | Recurring monthly revenue: the $250/mo membership, always on a card in RevOS, starting 30 days after the down payment. |
| **RPA** | Recurring Payment Authorization: the form the patient signs so the monthly membership is billed to their card ("Signed RPA filed" on the flash report). |
| **Outside payment** | A down payment the clinic collected itself (Care Credit, Cherry, cash, PatientNow, …), listed on the flash report admin view; RevOS bills the clinic for its share. |
| **Fortis** | The payment processor: Premier Wellness's one merchant account, shared by every clinic. RevOS charges, saves cards and refunds through it directly. |
| **LunarPay** | History: the payment platform between RevOS and Fortis until Dec 2026. It bills nothing now; `lunarpay*` columns keep its ids for old rows. |
| **Fortis Elements** | The iframe SDK that tokenizes card data client-side so raw PANs never reach RevOS. |
| **Token (account vault)** | The id Fortis returns after tokenizing a card (`PaymentMethod.fortisAccountVaultId`); RevOS reads it back from Fortis and charges by it. |
| **Charge** | A single debit. Statuses: `paid`, `pending` (ACH), `refunded`, `failed`, `authorized` (hold), `voided`. |
| **Refund** | Full/partial reversal of a settled charge; tracked in `refundedCents`. |
| **Subscription** | Recurring billing; RevOS's billing cron charges each period (`processor = "fortis"`). |
| **Payment schedule / installments** | A fixed set of dated payments (`PaymentSchedule`). |
| **Hold (auth)** | A Fortis auth-only charge that reserves funds; later captured or voided. |
| **Checkout session / payment link** | A one-time or reusable link a customer pays through (`CheckoutSession`). Reusable links stay `open` and spawn many charges/subs. |
| **Save-card link** | A link that vaults a customer's card with no charge. |
| **Master link** | A reusable global link where the payer chooses amounts: a down payment (optionally split 50/50) + optional fixed $250/mo subscription. |
| **Down payment** | The initial (non-recurring) payment; split by `revosDownPaymentSharePct`. |
| **Recurring charge** | A subscription cycle charge; identified by the description marker `"Subscription renewal"`; RevOS takes `revosRecurringShareCents` per cycle. |
| **Care credit** | Money a patient paid the clinic directly via external financing (e.g. CareCredit). No card charged; RevOS is *owed* its share. |
| **Advanced cost** | A cost RevOS fronted for a clinic (supplements, booklets); reduces RevOS net. |
| **Clinic payout** | Money RevOS has remitted to a clinic; reduces the clinic balance. |
| **Customer-facing fee** | 3.9% + $0.39 added on top of the base price; **RevOS revenue**. |
| **Processing cost** | 3.9% + $0.39 on the gross, booked as a **RevOS cost** (`processingCostCents`; the same model as the customer-facing fee). |
| **Balance due** | Per clinic: clinic's share of collected payments − care-credit RevOS take − payouts. See [reporting](./reporting.md). |
| **Billing attempt** | One try at charging a subscription period or installment, written before Fortis is called so a period is never charged twice. |
| **InBody / LookinBody** | Body-composition scanners / cloud; scans ingested via webhook and paired to customers by phone. |
| **Audit log** | Record of sensitive actions (`AuditLog`), written by `logAudit()`. |
