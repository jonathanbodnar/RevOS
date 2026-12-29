# RevOS Documentation

This folder is the **context graph** for RevOS — a complete, code-grounded set of
docs so any engineer or AI agent can open the repo and operate confidently.
Start with the root [`AGENTS.md`](../AGENTS.md), then dive into any node below.

## Reading order

1. [`architecture.md`](./architecture.md) — the big picture + diagrams (module
   map, request lifecycle, tenancy model).
2. [`data-model.md`](./data-model.md) — Prisma models, ER diagram, money rules.
3. [`auth-and-tenancy.md`](./auth-and-tenancy.md) — roles, sessions,
   impersonation, and the route guards.
4. [`api-reference.md`](./api-reference.md) — every page + API route with method,
   auth guard, and purpose.
5. Subsystem deep dives:
   - [`fortis.md`](./fortis.md) — Fortis direct and RevOS billing (since Dec 2026), Admin → Fortis billing, and the history of the move off LunarPay.
   - [`disputes.md`](./disputes.md) — card disputes (chargebacks) from Fortis: Admin → Disputes, the patient banner, Slack alerts.
   - [`payments.md`](./payments.md) — payment concepts, fees, failed charges, and what old LunarPay-era records hold.
   - [`reporting.md`](./reporting.md) — revenue-share math + clinic-balance formula.
   - [`payouts.md`](./payouts.md) — payout runs, invoices to clinics, implementor payroll,
     the Automations tier, clinic earnings, the clinic API and the revenue workbook import.
   - [`inbody.md`](./inbody.md) — InBody ingestion + phone auto-pairing.
   - [`call-center.md`](./call-center.md) — the call desk, call rules, Telnyx dialer.
   - [`call-center-import.md`](./call-center-import.md) — lead import, clinic connect link, CRM connectors.
   - [`flash-report.md`](./flash-report.md) — the implementors' daily flash
     report (`/flash`), what it updates in the call center, Slack, and the admin view.
   - [`sheet-sync.md`](./sheet-sync.md) — two-way sync with each clinic's Google Sheet (Apps Script + sync key).
   - [`text-reminders.md`](./text-reminders.md) — the public text opt-in page,
     privacy and terms pages, and how consent is recorded.
   - [`texting.md`](./texting.md) — appointment texts, replies (STOP, HELP,
     YES), the desk's spoken opt-in, reminders cron, offers, Telnyx setup.
6. [`operations.md`](./operations.md) — env, commands, cron, deploy, security.
7. [`glossary.md`](./glossary.md) — domain vocabulary.
8. [`security-review-2026-09.md`](./security-review-2026-09.md) — September
   security findings, fixes, and remaining scanner/lifecycle follow-up.

## Documentation graph

How the docs (and the subsystems they describe) connect:

```mermaid
graph TD
    A[AGENTS.md] --> ARCH[architecture.md]
    A --> OPS[operations.md]
    ARCH --> DM[data-model.md]
    ARCH --> AUTH[auth-and-tenancy.md]
    ARCH --> API[api-reference.md]
    ARCH --> PAY[payments.md]
    ARCH --> REP[reporting.md]
    ARCH --> IB[inbody.md]
    ARCH --> CC[call-center.md]
    CC --> CCI[call-center-import.md]
    CC --> FR[flash-report.md]
    REP --> FR
    CCI --> SS[sheet-sync.md]
    CC --> TX[texting.md]
    TX --> TR[text-reminders.md]
    DM --> CC
    AUTH --> API
    DM --> PAY
    DM --> REP
    DM --> IB
    PAY --> REP
    IB --> DM
    G[glossary.md] -.referenced by all.-> ARCH
    subgraph Roadmap
      FS[../FUTURE_SCOPE.md]
    end
    A --> FS
```

## Keeping docs in sync

Each doc cites the exact source files it describes. When you change a subsystem,
update the matching doc in the same change. The invariants listed in
[`AGENTS.md` §6](../AGENTS.md) are the highest-value things to keep accurate.
