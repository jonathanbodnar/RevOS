import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents, formatDate } from "@/lib/format";
import {
  resolvePeriod,
  downPaymentEconomics,
  recurringEconomics,
  netChargeAmountCents,
  type PeriodPreset,
} from "@/lib/reporting";
import {
  clinicAt,
  clinicBalance,
  dayOf,
  isOutsideMethod,
  METHOD_LABEL,
  outsideLine,
  chargeGoneAsOf,
  refundedBefore,
  RENEWAL_RE,
  type RefundStep,
} from "@/lib/payouts/rules";
import { chargebackScopes, clinicLedger, type ClinicLedger } from "@/lib/payouts/ledger";
import { sheetTotals } from "@/lib/payouts/sheet-server";
import { chargebackTimelines, clinicMoves, refundTimelines } from "@/lib/payouts/sources";
import { chargedBackBefore, effectiveRefunded } from "@/lib/disputes/chargeback-math";
import {
  parsePaymentsJson,
  formatDateOnly,
  csvEsc,
  csvMoney,
} from "@/lib/csv";
import { decryptField } from "@/lib/encryption";
import { ReportsFilters } from "./reports-filters";
import { ReportActions } from "./report-actions";
import { AdvancedCostForm } from "./advanced-cost-form";
import { DeleteCostButton } from "./delete-cost-button";
import { ClinicPayoutForm } from "./clinic-payout-form";
import { DeletePayoutButton } from "./delete-payout-button";

export const dynamic = "force-dynamic";

const VALID_PRESETS = ["mtd", "last_month", "ytd", "range", "all"];

function freqLabel(freq: string): string {
  switch (freq) {
    case "weekly":
      return "/wk";
    case "quarterly":
      return "/qtr";
    case "yearly":
      return "/yr";
    default:
      return "/mo";
  }
}

export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<{
    preset?: string;
    from?: string;
    to?: string;
    clinicId?: string;
    implementorId?: string;
  }>;
}) {
  const session = await requireAdmin();
  const sp = await searchParams;
  const now = new Date();
  const preset = (VALID_PRESETS.includes(sp.preset ?? "") ? sp.preset : "mtd") as PeriodPreset;
  const clinicId = sp.clinicId || "";
  const implementorId = sp.implementorId || "";
  const period = resolvePeriod(preset, sp.from, sp.to);
  // One view per page load, with the filters it was opened with.
  await logPageView(session, "ui.admin_reports.view", clinicId ? { targetType: "Clinic", targetId: clinicId, clinicId } : null, {
    preset,
    from: preset === "range" ? sp.from ?? null : null,
    to: preset === "range" ? sp.to ?? null : null,
    clinicId: clinicId || null,
    implementorId: implementorId || null,
  });

  // Date window for charges / advanced costs.
  const dateRange =
    period.start && period.end
      ? { gte: period.start, lte: period.end }
      : undefined;

  const chargeWhere = {
    status: { in: ["paid", "refunded"] },
    ...(dateRange ? { createdAt: dateRange } : {}),
  };
  const costWhere = dateRange ? { incurredOn: dateRange } : {};
  const careCreditWhere = dateRange ? { collectedOn: dateRange } : {};
  const outsideWhere = dateRange ? { collectedOn: dateRange } : {};
  const payoutWhere = dateRange ? { paidOn: dateRange } : {};

  // Filter options + lookups.
  const [clinics, implementors, savedReports] = await Promise.all([
    prisma.clinic.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        revosDownPaymentSharePct: true,
        implementorFeeCents: true,
        revosRecurringShareCents: true,
      },
    }),
    prisma.implementor.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true, commissionCents: true },
    }),
    prisma.savedReport.findMany({ orderBy: { createdAt: "desc" } }),
  ]);

  const clinicCfg = new Map(clinics.map((c) => [c.id, c]));
  // The payouts sheet's columns Lisa shows in Reports, summed per clinic for the period.
  const sheetCols = await sheetTotals(
    period.start ?? null,
    period.end ?? null,
    clinicId || null,
    implementorId ? new Set((await prisma.customer.findMany({ where: { implementorId }, select: { id: true } })).map((c) => c.id)) : null,
  );

  // Failed payments in scope (declines on manual charges, links, renewals,
  // installments). Never counted toward revenue — surfaced as a risk metric.
  const failedAgg = await prisma.charge.aggregate({
    where: {
      clinicId: clinicId ? clinicId : { not: null },
      status: "failed",
      ...(dateRange ? { createdAt: dateRange } : {}),
      ...(implementorId ? { customer: { implementorId } } : {}),
    },
    _sum: { amountCents: true },
    _count: true,
  });
  const failedCount = failedAgg._count ?? 0;
  const failedAmountCents = failedAgg._sum.amountCents ?? 0;

  // Scope filter shared by the patient-level metrics (clinic + implementor,
  // independent of the period window).
  const scopeCustomerWhere = {
    clinicId: clinicId ? clinicId : { not: null },
    ...(implementorId ? { implementorId } : {}),
  };

  // Patient-level metrics: active patients, patients sold per week, and time
  // on program all need charge history OUTSIDE the selected period (a patient
  // sold in March is still week 18 on program in July), so pull a minimal
  // all-time charge list for the scope.
  const [activePatientCount, allTimeCharges, allTimeCareCredits] =
    await Promise.all([
      prisma.customer.count({
        where: { ...scopeCustomerWhere, isActive: true },
      }),
      prisma.charge.findMany({
        where: {
          status: { in: ["paid", "refunded"] },
          customer: scopeCustomerWhere,
        },
        select: {
          customerId: true,
          createdAt: true,
          description: true,
          amountCents: true,
          refundedCents: true,
        },
        orderBy: { createdAt: "asc" },
      }),
      // Care credits are sales too (financed externally, no Charge row).
      prisma.careCredit.findMany({
        where: { customer: scopeCustomerWhere },
        select: { customerId: true, collectedOn: true },
      }),
    ]);

  // First non-recurring collection = the sale that put the patient on program.
  // Fully-refunded charges kept no money, so they anchor nothing (matching how
  // every revenue metric nets them to zero).
  const RECURRING_RE = /subscription renewal/i;
  const firstSaleByCustomer = new Map<string, Date>();
  const firstAnyByCustomer = new Map<string, Date>();
  const lastPaidByCustomer = new Map<string, Date>();
  for (const ch of allTimeCharges) {
    if (netChargeAmountCents(ch.amountCents, ch.refundedCents) <= 0) continue;
    if (!firstAnyByCustomer.has(ch.customerId)) {
      firstAnyByCustomer.set(ch.customerId, ch.createdAt);
    }
    if (
      !RECURRING_RE.test(ch.description || "") &&
      !firstSaleByCustomer.has(ch.customerId)
    ) {
      firstSaleByCustomer.set(ch.customerId, ch.createdAt);
    }
    lastPaidByCustomer.set(ch.customerId, ch.createdAt);
  }
  for (const cc of allTimeCareCredits) {
    const first = firstSaleByCustomer.get(cc.customerId);
    if (!first || cc.collectedOn < first) {
      firstSaleByCustomer.set(cc.customerId, cc.collectedOn);
    }
    const firstAny = firstAnyByCustomer.get(cc.customerId);
    if (!firstAny || cc.collectedOn < firstAny) {
      firstAnyByCustomer.set(cc.customerId, cc.collectedOn);
    }
    const last = lastPaidByCustomer.get(cc.customerId);
    if (!last || cc.collectedOn > last) {
      lastPaidByCustomer.set(cc.customerId, cc.collectedOn);
    }
  }
  const saleDates = new Map<string, Date>();
  for (const [cid, d] of firstAnyByCustomer) {
    saleDates.set(cid, firstSaleByCustomer.get(cid) ?? d);
  }

  // Patients sold in the selected period, averaged per week. The denominator
  // window must match the bounds the numerator applied — a half-open custom
  // range falls back to first-sale/now on the missing side only.
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const allSaleDates = [...saleDates.values()];
  const soldInPeriod = allSaleDates.filter(
    (d) =>
      (!period.start || d >= period.start) && (!period.end || d <= period.end),
  ).length;
  const spanStart =
    period.start ??
    (allSaleDates.length > 0
      ? new Date(Math.min(...allSaleDates.map((d) => d.getTime())))
      : null);
  const spanEnd = period.end ?? now;
  const periodSpanMs = spanStart
    ? Math.max(0, spanEnd.getTime() - spanStart.getTime())
    : 0;
  const periodWeeks = Math.max(1, periodSpanMs / WEEK_MS);
  const avgSoldPerWeek = soldInPeriod / periodWeeks;

  // ── Program-chart KPIs (adherence) ───────────────────────────────────────
  // Chart weeks are program-relative, not period-bounded, so they honor the
  // clinic/implementor scope but not the date window. Adherence = the share of
  // scheduled visits that were completed.
  const chartWeeksInScope = await prisma.chartWeek.findMany({
    where: { customer: scopeCustomerWhere },
    select: {
      customerId: true,
      weekNumber: true,
      scheduled: true,
      completed: true,
      progressNotes: true,
    },
  });
  const chart = {
    scheduled: 0,
    completed: 0,
    // Completed AND scheduled — the adherence numerator. Counting completed
    // independently of scheduled lets adherence exceed 100%.
    completedOfScheduled: 0,
    notes: 0,
    patients: new Set<string>(),
  };
  const chartByWeekNum = new Map<
    number,
    { scheduled: number; completed: number; completedOfScheduled: number }
  >();
  for (const w of chartWeeksInScope) {
    const hasNotes = !!(w.progressNotes && w.progressNotes.trim());
    if (w.scheduled) chart.scheduled += 1;
    if (w.completed) chart.completed += 1;
    if (w.scheduled && w.completed) chart.completedOfScheduled += 1;
    if (hasNotes) chart.notes += 1;
    if (w.scheduled || w.completed || hasNotes) chart.patients.add(w.customerId);
    const b =
      chartByWeekNum.get(w.weekNumber) ??
      { scheduled: 0, completed: 0, completedOfScheduled: 0 };
    if (w.scheduled) b.scheduled += 1;
    if (w.completed) b.completed += 1;
    if (w.scheduled && w.completed) b.completedOfScheduled += 1;
    chartByWeekNum.set(w.weekNumber, b);
  }
  const chartAdherence =
    chart.scheduled > 0 ? chart.completedOfScheduled / chart.scheduled : null;
  const chartPatientCount = chart.patients.size;
  const chartWeekBreakdown = [...chartByWeekNum.entries()]
    .map(([weekNumber, v]) => ({
      weekNumber,
      scheduled: v.scheduled,
      completed: v.completed,
      adherence:
        v.scheduled > 0 ? v.completedOfScheduled / v.scheduled : null,
    }))
    .sort((a, b) => a.weekNumber - b.weekNumber);

  // Customers in scope, with their period-bounded charges, active subs, costs.
  const customers = await prisma.customer.findMany({
    where: {
      clinicId: clinicId ? clinicId : { not: null },
      ...(implementorId ? { implementorId } : {}),
      OR: [
        { charges: { some: chargeWhere } },
        { subscriptions: { some: { status: "active" } } },
        { schedules: { some: { status: { in: ["active", "completed"] } } } },
        { advancedCosts: { some: costWhere } },
        { careCredits: { some: careCreditWhere } },
        { outsidePayments: { some: outsideWhere } },
      ],
    },
    include: {
      clinic: { select: { id: true, name: true } },
      implementor: { select: { id: true, name: true, commissionCents: true } },
      outsidePayments: {
        where: outsideWhere,
        orderBy: { collectedOn: "desc" },
        include: { implementor: { select: { id: true, name: true, commissionCents: true } } },
      },
      charges: { where: chargeWhere, orderBy: { createdAt: "asc" } },
      subscriptions: { where: { status: "active" } },
      schedules: {
        where: { status: { in: ["active", "completed", "cancelled"] } },
        orderBy: { createdAt: "desc" },
      },
      advancedCosts: { where: costWhere, orderBy: { incurredOn: "desc" } },
      careCredits: { where: careCreditWhere, orderBy: { collectedOn: "desc" } },
    },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
  });

  // ── Aggregate ──────────────────────────────────────────────────────────
  const t = {
    downCount: 0,
    downGross: 0,
    downBase: 0,
    processingFeeRevenue: 0,
    processingCost: 0,
    revosDownShare: 0,
    clinicDownShare: 0,
    implementorCommission: 0,
    refunds: 0,
    // Lost chargebacks, counted like refunds (beyond what was refunded already), net of reversals.
    chargebacks: 0,
    recurringCount: 0,
    recurringMonthlyGross: 0,
    recurringMonthlyBase: 0,
    recurringProcessingFee: 0,
    recurringProcessingCost: 0,
    revosRecurringShare: 0,
    clinicRecurringShare: 0,
    advancedCosts: 0,
    careCreditTotal: 0,
    careCreditCount: 0,
    careCreditRevosShare: 0,
    careCreditClinicShare: 0,
    // Cash, Cherry, PatientNow and other sales the clinic collected itself.
    outsideTotal: 0,
    outsideCount: 0,
    outsideRevosShare: 0,
    outsideClinicShare: 0,
    // The RevOS Automations tier fee, taken from what's due to clinics.
    automations: 0,
    // Payouts sheet rows and money columns: + owed to clinics, − owed by them.
    sheetAdjustments: 0,
  };

  // Each clinic's balance comes from the clinic ledger payout runs, clinic
  // earnings and the clinic API share (src/lib/payouts/ledger.ts), so the
  // numbers here are the runs' own: a settled period shows its run's lines,
  // a payment counts for the clinic the patient paid at (or whose run paid
  // it), a refund in the month it was made, and the implementor commission
  // once per patient (src/lib/payouts/commission.ts):
  //   balance = clinic share of RevOS-collected money
  //           − implementor commissions (taken from the clinic's due)
  //           − RevOS's share of money the clinic collected itself
  //           − the Automations tier fee
  //           − payouts already remitted + invoice payments received.
  const ledgerWindow = { from: period.start, to: period.end ? new Date(period.end.getTime() + 1) : null };
  const ledgerClinics = clinicId ? clinics.filter((c) => c.id === clinicId) : clinics;
  // Patients' moves between clinics: read once for every clinic's ledger.
  const moves = await clinicMoves();
  const ledgers: { id: string; name: string; ledger: ClinicLedger }[] = [];
  for (let i = 0; i < ledgerClinics.length; i += 4) {
    const batch = ledgerClinics.slice(i, i + 4);
    ledgers.push(...(await Promise.all(batch.map(async (c) => ({ id: c.id, name: c.name, ledger: await clinicLedger(c.id, ledgerWindow, now, { moves }) })))));
  }
  // An implementor filter keeps that implementor's patients' lines (and leaves the Automations fee out).
  const scopedIds = implementorId
    ? new Set((await prisma.customer.findMany({ where: { implementorId }, select: { id: true } })).map((c) => c.id))
    : null;
  const scopedLines = (l: ClinicLedger) => (scopedIds ? l.lines.filter((x) => x.customerId !== null && scopedIds.has(x.customerId)) : l.lines);
  const feeByCustomer = new Map<string, number>();
  for (const { ledger } of ledgers) {
    for (const l of scopedLines(ledger)) {
      t.implementorCommission += l.implementorFeeCents;
      if (l.method === "adjustment") t.sheetAdjustments += l.netCents;
      else t.automations += l.deductionCents;
      if (l.customerId && l.implementorFeeCents) feeByCustomer.set(l.customerId, (feeByCustomer.get(l.customerId) ?? 0) + l.implementorFeeCents);
    }
  }
  // True down payments only (not installments/renewals), for each clinic's
  // average down payment: at the clinic the patient paid at.
  const downsByClinic = new Map<string, { gross: number; count: number }>();
  // When each refund was made, so a refund counts in its own month.
  const periodEndX = period.end ? new Date(period.end.getTime() + 1) : null;
  const refundSteps = await refundTimelines(customers.flatMap((c) => c.charges));
  const refundedAsOfEnd = (ch: { id: string; refundedCents: number }) =>
    periodEndX ? refundedBefore(refundSteps.get(ch.id) ?? [], periodEndX) : ch.refundedCents;
  // Chargebacks count like refunds (docs/disputes.md): the money a charge no
  // longer has at the period's end is the larger of refunded and charged back.
  const cbTimelines = await chargebackTimelines(customers.flatMap((c) => c.charges));
  // What a charge no longer has at the period's end, the way payouts count it (rules.ts chargeGoneAsOf).
  const goneAsOfEnd = (ch: { id: string; refundedCents: number }) =>
    periodEndX ? chargeGoneAsOf(refundSteps.get(ch.id) ?? [], cbTimelines.get(ch.id), periodEndX) : effectiveRefunded(ch.refundedCents, chargedBackBefore(cbTimelines.get(ch.id), new Date(8.64e15)));
  // A chargeback comes out of the clinic's share only where a payout run takes
  // it back (not on a charge from before the clinic's runs start, which the
  // workbook paid): there RevOS absorbs it, as payouts do (docs/payouts.md).
  const cbScopes = await chargebackScopes(clinics.map((c) => c.id));
  const clinicTakesChargeback = (at: string | null, ch: { id: string; createdAt: Date }) => !at || (cbScopes.get(at)?.(ch) ?? true);
  /** The split with `gone` cents gone, where only `clinicGone` of it comes out of the clinic's share (RevOS absorbs the rest). */
  const withLoss = <E extends { clinicShareCents: number; revosShareCents: number; clinicProfitCents: number; revosProfitCents: number }>(eco: (net: number) => E, amount: number, gone: number, clinicGone: number): E => {
    const g = eco(netChargeAmountCents(amount, gone));
    if (clinicGone >= gone) return g;
    const c = eco(netChargeAmountCents(amount, clinicGone));
    const keep = c.clinicShareCents - g.clinicShareCents;
    const keepProfit = c.clinicProfitCents - g.clinicProfitCents;
    return { ...g, clinicShareCents: c.clinicShareCents, revosShareCents: g.revosShareCents - keep, clinicProfitCents: c.clinicProfitCents, revosProfitCents: g.revosProfitCents - keepProfit };
  };

  type Row = {
    id: string;
    name: string;
    clinic: string;
    implementor: string | null;
    downPayments: {
      amount: number;
      date: Date;
      kind: "down" | "installment" | "other";
      // The date the payment was originally scheduled for, when the charge
      // came from a payment schedule (parsed from the description marker).
      scheduledFor: string | null;
    }[];
    subs: { amount: number; freq: string; next: Date | null; pending: boolean }[];
    scheduled: {
      status: string;
      // Single-payment schedules are one-time scheduled charges, not
      // installment plans — labeled differently in UI/CSV.
      oneTime: boolean;
      payments: { amount: number; date: string; status?: string }[];
    }[];
    careCredits: { amount: number; date: Date; note: string | null }[];
    outsidePayments: { amount: number; date: Date; method: string }[];
    refunds: number;
    notes: string | null;
    // Weeks on program: week 1 starts at the first (non-recurring) charge.
    programWeeks: number | null;
    programActive: boolean;
    revosProfit: number;
    clinicProfit: number;
  };
  const rows: Row[] = [];

  // "Installment payment (scheduled 2026-08-01)" / "(reconciled 2026-08-01)"
  // markers on installment charges (the reconciled ones are from before Dec 2026).
  const SCHEDULED_FOR_RE = /\((?:scheduled|reconciled) (\d{4}-\d{2}-\d{2})\)/;

  function chargeKind(
    description: string | null,
  ): "down" | "installment" | "other" {
    const d = (description || "").toLowerCase();
    if (d.includes("installment")) return "installment";
    if (
      d.includes("subscription") ||
      d.includes("recurring") ||
      d.includes("(auto)")
    ) {
      return "other";
    }
    return "down";
  }

  for (const cust of customers) {
    const cfg =
      (cust.clinicId && clinicCfg.get(cust.clinicId)) || {
        revosDownPaymentSharePct: 50,
        implementorFeeCents: 14000,
        revosRecurringShareCents: 7500,
      };

    let custRevos = 0;
    // The patient's implementor commission, once per patient, as the
    // clinic ledger counts it in this period (it comes out of the clinic's half).
    let custClinic = -(feeByCustomer.get(cust.id) ?? 0);
    let custRefunds = 0;
    const downPayments: {
      amount: number;
      date: Date;
      kind: "down" | "installment" | "other";
      scheduledFor: string | null;
    }[] = [];

    for (const ch of cust.charges) {
      // Refunds are recorded against the original charge. Revenue
      // share uses the amount still collected at the period's end: a refund
      // made later counts in its own month (below), so a closed month's
      // numbers don't change after the fact.
      const refundedCents = refundedAsOfEnd(ch);
      const goneCents = goneAsOfEnd(ch);
      t.chargebacks += goneCents - refundedCents;
      const netAmountCents = netChargeAmountCents(ch.amountCents, goneCents);
      const clinicGone = clinicTakesChargeback(clinicAt(moves.get(cust.id), ch.createdAt, ch.clinicId ?? cust.clinicId), ch) ? goneCents : refundedCents;
      // Recurring/subscription charges (real Charge rows, written by the
      // billing run; older ones by the old processor) are counted as ACTUAL
      // recurring revenue for the selected period — no longer projected from
      // the Subscription table. Match the exact "Subscription renewal" marker
      // billing writes (RENEWAL_DESCRIPTION), so a down payment merely described as
      // e.g. "Down payment + monthly subscription" is NOT misclassified.
      const isRecurring = /subscription renewal/.test(
        (ch.description || "").toLowerCase(),
      );
      if (isRecurring) {
        const eco = withLoss((net) => recurringEconomics(net, cfg), ch.amountCents, goneCents, clinicGone);
        t.recurringCount += 1;
        t.recurringMonthlyGross += eco.grossCents;
        t.recurringMonthlyBase += eco.baseCents;
        t.recurringProcessingFee += eco.processingFeeCents;
        t.recurringProcessingCost += eco.processingCostCents;
        t.revosRecurringShare += eco.revosShareCents;
        t.clinicRecurringShare += eco.clinicShareCents;
        t.refunds += refundedCents;
        custRefunds += refundedCents;
        custRevos += eco.revosProfitCents;
        custClinic += eco.clinicProfitCents;
        continue;
      }

      // The commission is the patient's, from the clinic ledger (above).
      const eco = withLoss((net) => downPaymentEconomics(net, cfg, null), ch.amountCents, goneCents, clinicGone);
      t.downCount += 1;
      t.downGross += eco.grossCents;
      t.downBase += eco.baseCents;
      t.processingFeeRevenue += eco.processingFeeCents;
      t.processingCost += eco.processingCostCents;
      t.revosDownShare += eco.revosShareCents;
      t.clinicDownShare += eco.clinicShareCents;
      t.refunds += refundedCents;
      custRefunds += refundedCents;
      custRevos += eco.revosProfitCents;
      custClinic += eco.clinicProfitCents;
      if (netAmountCents > 0) {
        const kind = chargeKind(ch.description);
        const at = clinicAt(moves.get(cust.id), ch.createdAt, ch.clinicId ?? cust.clinicId);
        if (at && kind === "down") {
          const d = downsByClinic.get(at) ?? { gross: 0, count: 0 };
          d.gross += netAmountCents;
          d.count += 1;
          downsByClinic.set(at, d);
        }
        downPayments.push({
          amount: netAmountCents,
          date: ch.createdAt,
          kind,
          scheduledFor: SCHEDULED_FOR_RE.exec(ch.description ?? "")?.[1] ?? null,
        });
      }
    }

    const scheduled = cust.schedules.map((s) => {
      const payments = parsePaymentsJson(s.paymentsJson);
      // One-time = a single scheduled item that IS the whole plan. A
      // rescheduled multi-item plan can have a 1-item snapshot but its total
      // still covers the full package, so require the totals to agree.
      const oneTime =
        payments.length === 1 &&
        s.totalAmountCents === Math.round(payments[0].amount);
      return { status: s.status, oneTime, payments };
    });

    // Subscriptions are shown for context (plan amount + next charge date), but
    // recurring REVENUE now comes from the real recurring Charge rows above —
    // not projected here — so a sub contributes to totals only when it actually
    // bills. `pending` still flags a sub whose first charge hasn't happened yet.
    const subs: { amount: number; freq: string; next: Date | null; pending: boolean }[] = [];
    for (const s of cust.subscriptions) {
      const firstCharge = s.nextPaymentOn ?? s.startOn ?? null;
      const hasCollected = firstCharge != null && firstCharge.getTime() <= now.getTime();
      subs.push({
        amount: s.amountCents,
        freq: s.frequency,
        next: s.nextPaymentOn,
        pending: !hasCollected,
      });
    }

    // Care credits and other sales the clinic collected itself: split like a
    // down payment (no card, so no fee). The clinic already holds the money,
    // so RevOS's share is OWED by the clinic: it reduces its balance.
    const careCredits: { amount: number; date: Date; note: string | null }[] = [];
    for (const cc of cust.careCredits) {
      const line = outsideLine({ id: cc.id, customerId: cust.id, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, null);
      t.careCreditTotal += cc.amountCents;
      t.careCreditCount += 1;
      t.careCreditRevosShare += line.revosShareCents;
      t.careCreditClinicShare += line.clinicShareCents;
      custRevos += line.revosShareCents;
      custClinic += line.clinicShareCents;
      careCredits.push({ amount: cc.amountCents, date: cc.collectedOn, note: cc.note });
    }
    const outsidePayments: { amount: number; date: Date; method: string }[] = [];
    for (const op of cust.outsidePayments) {
      if (!isOutsideMethod(op.method)) continue;
      const line = outsideLine({ id: op.id, customerId: cust.id, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, null);
      t.outsideTotal += op.amountCents;
      t.outsideCount += 1;
      t.outsideRevosShare += line.revosShareCents;
      t.outsideClinicShare += line.clinicShareCents;
      custRevos += line.revosShareCents;
      custClinic += line.clinicShareCents;
      outsidePayments.push({ amount: op.amountCents, date: op.collectedOn, method: METHOD_LABEL[op.method] });
    }

    // Advanced costs roll into the aggregate RevOS NET, not the per-patient
    // 50/50 share columns.
    for (const ac of cust.advancedCosts) {
      t.advancedCosts += ac.amountCents;
    }

    // Time on program: week 1 begins at the sale (first non-recurring charge).
    // Active patients count up to today; ended patients stop at their last
    // collected charge. Week numbers align with "week N" InBody scans.
    const startedOn = saleDates.get(cust.id) ?? null;
    const programActive =
      cust.isActive &&
      (cust.subscriptions.length > 0 ||
        cust.schedules.some((s) => s.status === "active"));
    const programEnd = programActive
      ? now
      : (lastPaidByCustomer.get(cust.id) ?? startedOn);
    const programWeeks =
      startedOn && programEnd
        ? Math.max(
            1,
            Math.floor((programEnd.getTime() - startedOn.getTime()) / WEEK_MS) + 1,
          )
        : null;

    rows.push({
      id: cust.id,
      name:
        [cust.firstName, cust.lastName].filter(Boolean).join(" ") ||
        cust.email ||
        "Unnamed",
      clinic: cust.clinic?.name ?? "—",
      implementor: cust.implementor?.name ?? null,
      downPayments,
      subs,
      scheduled,
      careCredits,
      outsidePayments,
      refunds: custRefunds,
      notes: decryptField(cust.paymentNotes),
      programWeeks,
      programActive,
      revosProfit: custRevos,
      clinicProfit: custClinic,
    });
  }

  // "Currently billing" cohort: derived from the same rows the table shows
  // (the customers query's OR pulls in every active-sub/active-schedule
  // patient regardless of period), so the card and the table agree.
  const activeBillingCount = rows.filter((r) => r.programActive).length;
  const activeDurations = rows
    .filter((r) => r.programActive && r.programWeeks != null)
    .map((r) => r.programWeeks as number);
  const avgProgramWeeks =
    activeDurations.length > 0
      ? activeDurations.reduce((s, w) => s + w, 0) / activeDurations.length
      : null;

  // Clinic-level advanced costs (no customer) in scope, plus per-customer ones.
  const clinicLevelCosts = await prisma.advancedCost.findMany({
    where: {
      customerId: null,
      ...(clinicId ? { clinicId } : { clinicId: { not: null } }),
      ...costWhere,
    },
    include: { clinic: { select: { name: true } } },
    orderBy: { incurredOn: "desc" },
  });
  const allCostsForList = await prisma.advancedCost.findMany({
    where: {
      ...(clinicId ? { clinicId } : { clinicId: { not: null } }),
      ...costWhere,
    },
    include: {
      clinic: { select: { name: true } },
      customer: { select: { firstName: true, lastName: true, email: true } },
    },
    orderBy: { incurredOn: "desc" },
  });
  for (const ac of clinicLevelCosts) t.advancedCosts += ac.amountCents;

  // Refunds and chargebacks made in the period on charges from before it:
  // they count now, not in the month the charge was made (that month's
  // numbers stay put). A chargeback reversed in the period gives it back.
  if (period.start) {
    const earlierSelect = { id: true, customerId: true, clinicId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: { clinicId: true } } } as const;
    const refundedEarlier = await prisma.charge.findMany({
      where: { status: { in: ["paid", "refunded"] }, refundedCents: { gt: 0 }, createdAt: { lt: period.start }, customer: scopeCustomerWhere },
      select: earlierSelect,
    });
    const disputedIds = [...new Set((await prisma.dispute.findMany({ where: { chargeId: { not: null } }, select: { chargeId: true } })).map((d) => d.chargeId as string))];
    const disputedEarlier = disputedIds.length
      ? await prisma.charge.findMany({
          where: { id: { in: disputedIds }, status: { in: ["paid", "refunded"] }, createdAt: { lt: period.start }, customer: scopeCustomerWhere },
          select: earlierSelect,
        })
      : [];
    const earlier = [...new Map([...refundedEarlier, ...disputedEarlier].map((c) => [c.id, c])).values()];
    const steps = await refundTimelines(earlier);
    const cbs = await chargebackTimelines(earlier);
    const endX = periodEndX ?? new Date(8.64e15);
    for (const ch of earlier) {
      const s: RefundStep[] = steps.get(ch.id) ?? [];
      const refundedThen = refundedBefore(s, period.start);
      const refundedNow = periodEndX ? refundedBefore(s, periodEndX) : ch.refundedCents;
      const before = chargeGoneAsOf(s, cbs.get(ch.id), period.start);
      const after = periodEndX ? chargeGoneAsOf(s, cbs.get(ch.id), endX) : effectiveRefunded(refundedNow, chargedBackBefore(cbs.get(ch.id), endX));
      if (after === before && refundedNow === refundedThen) continue;
      const at = clinicAt(moves.get(ch.customerId), ch.createdAt, ch.clinicId ?? ch.customer.clinicId);
      const cfg = (at && clinicCfg.get(at)) || { revosDownPaymentSharePct: 50, implementorFeeCents: 14000, revosRecurringShareCents: 7500 };
      const takes = clinicTakesChargeback(at, ch);
      t.refunds += refundedNow - refundedThen;
      t.chargebacks += after - refundedNow - (before - refundedThen);
      if (RENEWAL_RE.test(ch.description ?? "")) {
        const a = withLoss((net) => recurringEconomics(net, cfg), ch.amountCents, after, takes ? after : refundedNow);
        const b = withLoss((net) => recurringEconomics(net, cfg), ch.amountCents, before, takes ? before : refundedThen);
        t.recurringMonthlyGross += a.grossCents - b.grossCents;
        t.recurringMonthlyBase += a.baseCents - b.baseCents;
        t.recurringProcessingFee += a.processingFeeCents - b.processingFeeCents;
        t.recurringProcessingCost += a.processingCostCents - b.processingCostCents;
        t.revosRecurringShare += a.revosShareCents - b.revosShareCents;
        t.clinicRecurringShare += a.clinicShareCents - b.clinicShareCents;
      } else {
        const a = withLoss((net) => downPaymentEconomics(net, cfg, null), ch.amountCents, after, takes ? after : refundedNow);
        const b = withLoss((net) => downPaymentEconomics(net, cfg, null), ch.amountCents, before, takes ? before : refundedThen);
        t.downGross += a.grossCents - b.grossCents;
        t.downBase += a.baseCents - b.baseCents;
        t.processingFeeRevenue += a.processingFeeCents - b.processingFeeCents;
        t.processingCost += a.processingCostCents - b.processingCostCents;
        t.revosDownShare += a.revosShareCents - b.revosShareCents;
        t.clinicDownShare += a.clinicShareCents - b.clinicShareCents;
      }
    }
  }

  // Clinic payouts in scope, for display (balances take them from the ledger).
  const payouts = await prisma.clinicPayout.findMany({
    where: {
      ...(clinicId ? { clinicId } : {}),
      ...payoutWhere,
    },
    include: {
      clinic: { select: { id: true, name: true } },
      payoutRun: { select: { id: true, periodStart: true, periodEnd: true } },
    },
    orderBy: { paidOn: "desc" },
  });
  const payoutsTotal = payouts.reduce((s, p) => s + p.amountCents, 0);

  // Clinic balances (what RevOS still owes each clinic) within scope.
  const clinicBalances = ledgers
    .map(({ id, name, ledger }) => {
      const lines = scopedLines(ledger);
      const payoutsCents = ledger.payouts.reduce((s, p) => s + p.amountCents, 0);
      const invoicePaidCents = ledger.invoicePayments.reduce((s, p) => s + p.amountCents, 0);
      const b = clinicBalance(lines, payoutsCents, invoicePaidCents);
      const downs = downsByClinic.get(id) ?? { gross: 0, count: 0 };
      return {
        id,
        name,
        active: lines.length > 0 || payoutsCents > 0 || invoicePaidCents > 0,
        clinicCollectedShare: b.collectedShareCents,
        implementorFees: b.implementorFeesCents,
        outsideOwed: b.outsideOwedCents,
        automations: b.automationsCents,
        adjustments: b.adjustmentsCents,
        chargebacks: b.chargebacksCents,
        payouts: b.payoutsCents,
        invoicePayments: b.invoicePaymentsCents,
        downCount: downs.count,
        avgDownPaymentCents: downs.count > 0 ? Math.round(downs.gross / downs.count) : null,
        balanceDue: b.balanceCents,
      };
    })
    .filter((c) => c.active)
    .sort((a, b) => b.balanceDue - a.balanceDue);
  const invoicePaymentsTotal = clinicBalances.reduce((s, c) => s + c.invoicePayments, 0);
  const totalBalanceDue = clinicBalances.reduce((s, c) => s + c.balanceDue, 0);

  // Headline split: post-fee base split (down + recurring) plus money the
  // clinics collected themselves (Care Credit and the rest).
  const revosShareTotal =
    t.revosDownShare + t.revosRecurringShare + t.careCreditRevosShare + t.outsideRevosShare;
  const clinicProfit =
    t.clinicDownShare + t.clinicRecurringShare + t.careCreditClinicShare + t.outsideClinicShare;
  // RevOS NET = its share + processing-fee residual + the Automations fee −
  // advanced costs. Implementor commissions come out of the clinics' half, so
  // they don't reduce it: base = clinic due + RevOS share + commission.
  const feeResidual =
    t.processingFeeRevenue +
    t.recurringProcessingFee -
    t.processingCost -
    t.recurringProcessingCost;
  // Sheet adjustments RevOS pays a clinic come out of it (and ones a clinic owes add to it).
  const revosNet =
    revosShareTotal + feeResidual + t.automations - t.advancedCosts - t.sheetAdjustments;

  const filtersJson = JSON.stringify({
    preset,
    from: sp.from ?? "",
    to: sp.to ?? "",
    clinicId,
    implementorId,
  });

  // ── CSV export (per-patient rows + a summary block) ──────────────────────
  const money = csvMoney;
  const csvLines: string[] = [];
  csvLines.push(`RevOS Report,${csvEsc(period.label)}`);
  csvLines.push(
    `Scope,${csvEsc(clinicId ? clinics.find((c) => c.id === clinicId)?.name ?? "" : "All clinics")}`,
  );
  csvLines.push("");
  csvLines.push(
    [
      "Patient",
      "Clinic",
      "Implementor",
      "On program (wks)",
      "Program status",
      "Down payments",
      "Down payment dates",
      "Monthly sub",
      "Scheduled payments",
      "Care credit",
      "Paid at clinic (other)",
      "Refunds",
      "Notes",
      "RevOS share",
      "Clinic share (after commission)",
    ].join(","),
  );
  for (const r of rows) {
    const downTotal = r.downPayments.reduce((s, d) => s + d.amount, 0);
    const downDates = r.downPayments
      .map((d) => {
        const label =
          d.kind === "installment"
            ? "scheduled installment"
            : d.kind === "other"
              ? "other"
              : "down";
        const schedFor = d.scheduledFor
          ? ` scheduled for ${formatDateOnly(d.scheduledFor)}`
          : "";
        return `${formatDate(d.date)} [${label}${schedFor}]`;
      })
      .join("; ");
    const subStr = r.subs
      .map((s) => {
        const next = s.next
          ? ` scheduled ${formatDateOnly(s.next.toISOString().slice(0, 10))}`
          : "";
        return `${money(s.amount)}${freqLabel(s.freq)}${s.pending ? " (pending)" : ""}${next}`;
      })
      .join("; ");
    const schedStr = r.scheduled
      .map((s) => {
        const dates = s.payments
          .map(
            (p) =>
              `${formatDateOnly(p.date)} ${money(p.amount)}${p.status ? ` ${p.status}` : ""}`,
          )
          .join(" | ");
        const label = s.oneTime ? "one-time scheduled" : "installments";
        return `${label} (${s.status}): ${dates || "no dates stored"}`;
      })
      .join("; ");
    const ccTotal = r.careCredits.reduce((s, c) => s + c.amount, 0);
    const outsideStr = r.outsidePayments
      .map((o) => `${o.method} ${money(o.amount)} ${formatDate(o.date)}`)
      .join("; ");
    csvLines.push(
      [
        csvEsc(r.name),
        csvEsc(r.clinic),
        csvEsc(r.implementor ?? ""),
        r.programWeeks != null ? String(r.programWeeks) : "",
        r.programWeeks != null ? (r.programActive ? "active" : "ended") : "",
        money(downTotal),
        csvEsc(downDates),
        csvEsc(subStr),
        csvEsc(schedStr),
        ccTotal > 0 ? money(ccTotal) : "",
        csvEsc(outsideStr),
        money(r.refunds),
        csvEsc(r.notes ?? ""),
        money(r.revosProfit),
        money(r.clinicProfit),
      ].join(","),
    );
  }
  csvLines.push("");
  csvLines.push("Summary,Amount");
  csvLines.push(`RevOS share,${money(revosShareTotal)}`);
  csvLines.push(`Clinic share,${money(clinicProfit)}`);
  csvLines.push(`RevOS net (after fees & costs),${money(revosNet)}`);
  csvLines.push(`Active patients,${activePatientCount}`);
  csvLines.push(`Active patients currently billing,${activeBillingCount}`);
  csvLines.push(`Patients sold in period,${soldInPeriod}`);
  csvLines.push(`Avg patients sold per week,${avgSoldPerWeek.toFixed(2)}`);
  csvLines.push(
    `Avg time on program (weeks),${avgProgramWeeks != null ? avgProgramWeeks.toFixed(1) : ""}`,
  );
  csvLines.push(`Patients with a program chart,${chartPatientCount}`);
  csvLines.push(`Visits scheduled,${chart.scheduled}`);
  csvLines.push(`Visits completed,${chart.completed}`);
  csvLines.push(
    `Visit adherence,${chartAdherence != null ? `${Math.round(chartAdherence * 100)}%` : ""}`,
  );
  csvLines.push(`Progress notes logged,${chart.notes}`);
  if (chartWeekBreakdown.length > 0) {
    csvLines.push("");
    csvLines.push("Program week,Scheduled,Completed,Adherence (program-to-date)");
    for (const w of chartWeekBreakdown) {
      csvLines.push(
        `Week ${w.weekNumber},${w.scheduled},${w.completed},${w.adherence != null ? `${Math.round(w.adherence * 100)}%` : ""}`,
      );
    }
    csvLines.push(""); // separate the 4-col table from the resumed 2-col summary
  }
  csvLines.push(`Down payments gross,${money(t.downGross)}`);
  csvLines.push(`Recurring collected gross,${money(t.recurringMonthlyGross)}`);
  csvLines.push(`Care credit collected,${money(t.careCreditTotal)}`);
  csvLines.push(`Care credit RevOS take (owed by clinic),${money(t.careCreditRevosShare)}`);
  csvLines.push(`Paid at clinic (cash / Cherry / PatientNow / other),${money(t.outsideTotal)}`);
  csvLines.push(`Paid at clinic RevOS take (owed by clinic),${money(t.outsideRevosShare)}`);
  csvLines.push(`Refunds,${money(t.refunds)}`);
  csvLines.push(`Chargebacks (lost to the bank; counted like refunds),${money(t.chargebacks)}`);
  csvLines.push(`Failed payments (count),${failedCount}`);
  csvLines.push(`Failed payments (amount attempted),${money(failedAmountCents)}`);
  csvLines.push(`Implementor commissions (from clinic share),${money(t.implementorCommission)}`);
  csvLines.push(`Automations tier fees (from clinic share),${money(t.automations)}`);
  csvLines.push(`Payouts sheet adjustments (+ owed to clinics),${money(t.sheetAdjustments)}`);
  csvLines.push(`Advanced costs,${money(t.advancedCosts)}`);
  csvLines.push(`Payouts to clinics,${money(payoutsTotal)}`);
  csvLines.push(`Invoice payments from clinics,${money(invoicePaymentsTotal)}`);
  csvLines.push(`Balance still owed to clinics,${money(totalBalanceDue)}`);
  csvLines.push("");
  csvLines.push(
    "Clinic,Clinic share collected,Chargebacks,Implementor commissions,Paid at clinic (RevOS share owed),Automations tier,Sheet adjustments,Payouts,Invoice payments,Balance due,Down payments,Avg down payment",
  );
  for (const c of clinicBalances) {
    csvLines.push(
      [
        csvEsc(c.name),
        money(c.clinicCollectedShare),
        money(c.chargebacks),
        money(c.implementorFees),
        money(c.outsideOwed),
        money(c.automations),
        money(c.adjustments),
        money(c.payouts),
        money(c.invoicePayments),
        money(c.balanceDue),
        String(c.downCount),
        c.avgDownPaymentCents != null ? money(c.avgDownPaymentCents) : "",
      ].join(","),
    );
  }
  const csv = csvLines.join("\n");
  const csvFilename = `revos-report-${preset}-${new Date().toISOString().slice(0, 10)}.csv`;

  const summary: {
    label: string;
    value: string;
    sub?: string;
    accent?: boolean;
    alert?: boolean;
  }[] = [
    { label: "RevOS share", value: formatMoneyCents(revosShareTotal), accent: true },
    {
      label: "Clinic share",
      value: formatMoneyCents(clinicProfit),
      sub: `${formatMoneyCents(t.implementorCommission)} of it to implementors`,
    },
    {
      label: "RevOS net",
      value: formatMoneyCents(revosNet),
      sub: "after fees & costs, with the Automations tier",
    },
    {
      label: "Active patients",
      value: activePatientCount.toLocaleString(),
      sub: `${activeBillingCount} currently billing`,
    },
    {
      label: "Patients sold / week",
      value: avgSoldPerWeek.toFixed(1),
      sub: `${soldInPeriod} sold in period`,
    },
    {
      label: "Avg time on program",
      value: avgProgramWeeks != null ? `${avgProgramWeeks.toFixed(1)} wks` : "—",
      sub: "patients currently billing",
    },
    {
      label: "Visit adherence",
      value:
        chartAdherence != null ? `${Math.round(chartAdherence * 100)}%` : "—",
      sub: `${chart.completedOfScheduled}/${chart.scheduled} scheduled visits done · ${chartPatientCount} charted (program-to-date)`,
    },
    {
      label: "Down payments",
      value: formatMoneyCents(t.downGross),
      sub: `${t.downCount} payment${t.downCount === 1 ? "" : "s"}`,
    },
    {
      label: "Recurring (collected)",
      value: formatMoneyCents(t.recurringMonthlyGross),
      sub: `${t.recurringCount} recurring charge${t.recurringCount === 1 ? "" : "s"} in period`,
    },
    {
      label: "Care credit",
      value: formatMoneyCents(t.careCreditTotal),
      sub: `${t.careCreditCount} logged · RevOS take ${formatMoneyCents(t.careCreditRevosShare)}`,
    },
    {
      label: "Paid at clinic",
      value: formatMoneyCents(t.outsideTotal),
      sub: `${t.outsideCount} cash / Cherry / PatientNow · RevOS take ${formatMoneyCents(t.outsideRevosShare)}`,
    },
    {
      label: "Automations tier",
      value: formatMoneyCents(t.automations),
      sub: "taken from what's due to clinics",
    },
    {
      label: "Balance owed to clinics",
      value: formatMoneyCents(totalBalanceDue),
      sub: `after ${formatMoneyCents(payoutsTotal)} paid out`,
    },
    { label: "Refunds", value: formatMoneyCents(t.refunds) },
    ...(t.chargebacks ? [{ label: "Chargebacks", value: formatMoneyCents(t.chargebacks) }] : []),
    { label: "Advanced costs", value: formatMoneyCents(t.advancedCosts) },
    {
      label: "Failed payments",
      value: failedCount.toLocaleString(),
      sub: `${formatMoneyCents(failedAmountCents)} attempted · not in revenue`,
      alert: failedCount > 0,
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Reporting center</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Revenue share, implementor commissions &amp; profit across all clinics.
          </p>
        </div>
        <ReportActions
          filtersJson={filtersJson}
          csv={csv}
          csvFilename={csvFilename}
          savedReports={savedReports.map((r) => ({
            id: r.id,
            name: r.name,
            filtersJson: r.filtersJson,
          }))}
        />
      </div>

      <ReportsFilters
        clinics={clinics.map((c) => ({ id: c.id, name: c.name }))}
        implementors={implementors.map((i) => ({ id: i.id, name: i.name }))}
        current={{
          preset,
          from: sp.from ?? "",
          to: sp.to ?? "",
          clinicId,
          implementorId,
        }}
      />

      {/* Printable report */}
      <div id="report-print" className="space-y-6">
        <div className="hidden print:block">
          <h1 className="text-lg font-bold">RevOS Report — {period.label}</h1>
          <p className="text-sm text-slate-500">
            {clinicId ? clinics.find((c) => c.id === clinicId)?.name : "All clinics"}
            {implementorId
              ? ` · ${implementors.find((i) => i.id === implementorId)?.name}`
              : ""}
          </p>
        </div>

        <div className="text-xs text-slate-500 print-hidden">
          Period: <span className="font-medium text-slate-700">{period.label}</span>
        </div>

        {/* Summary cards */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          {summary.map((s) => (
            <div
              key={s.label}
              className={`card-pad ${s.accent ? "ring-2 ring-brand-900/10" : ""}`}
            >
              <div className="text-xs text-slate-500">{s.label}</div>
              <div
                className={`mt-1 text-2xl font-semibold ${s.alert ? "text-red-600" : "text-slate-900"}`}
              >
                {s.value}
              </div>
              {s.sub && <div className="text-xs text-slate-400 mt-0.5">{s.sub}</div>}
            </div>
          ))}
        </div>

        {/* Profit breakdown */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="card-pad space-y-2">
            <h3 className="text-sm font-semibold text-slate-900 mb-2">
              Down payment revenue share
            </h3>
            <BreakdownRow label="Gross collected" value={t.downGross} />
            <BreakdownRow label="Base (fee removed)" value={t.downBase} muted />
            <BreakdownRow label="RevOS share (50%)" value={t.revosDownShare} />
            <BreakdownRow label="Clinic share (50%)" value={t.clinicDownShare} />
            <BreakdownRow label="Processing fees (RevOS revenue)" value={t.processingFeeRevenue} />
            <BreakdownRow label="Processing costs" value={-t.processingCost} negative />
            <BreakdownRow label="Implementor commissions (from the clinic share)" value={-t.implementorCommission} negative />
          </div>

          <div className="card-pad space-y-2">
            <h3 className="text-sm font-semibold text-slate-900 mb-2">
              Recurring revenue (collected in period)
            </h3>
            <BreakdownRow label="Recurring collected (gross)" value={t.recurringMonthlyGross} />
            <BreakdownRow label="Base (fee removed)" value={t.recurringMonthlyBase} muted />
            <BreakdownRow label="RevOS share ($/cycle)" value={t.revosRecurringShare} />
            <BreakdownRow label="Clinic share" value={t.clinicRecurringShare} />
            <BreakdownRow label="Processing fees (RevOS revenue)" value={t.recurringProcessingFee} />
            <BreakdownRow label="Processing costs" value={-t.recurringProcessingCost} negative />
          </div>
        </div>

        {/* Program-chart adherence by week */}
        {chartWeekBreakdown.length > 0 && (
          <div className="card overflow-hidden">
            <div className="px-5 py-3 border-b border-line">
              <h3 className="text-sm font-semibold text-slate-900">
                Program adherence by week
              </h3>
              <p className="text-xs text-slate-500">
                Completed vs scheduled visits across {chartPatientCount} charted
                patient{chartPatientCount === 1 ? "" : "s"}
                {clinicId ? " in this clinic" : ""} · overall{" "}
                {chartAdherence != null
                  ? `${Math.round(chartAdherence * 100)}%`
                  : "—"}
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Program week</th>
                    <th className="text-right">Scheduled</th>
                    <th className="text-right">Completed</th>
                    <th className="text-right pr-5">Adherence</th>
                  </tr>
                </thead>
                <tbody>
                  {chartWeekBreakdown.map((w) => (
                    <tr key={w.weekNumber}>
                      <td className="font-medium text-slate-900">
                        Week {w.weekNumber}
                      </td>
                      <td className="text-right text-slate-600 tabular-nums">
                        {w.scheduled}
                      </td>
                      <td className="text-right text-slate-600 tabular-nums">
                        {w.completed}
                      </td>
                      <td className="text-right font-medium text-slate-900 tabular-nums pr-5">
                        {w.adherence != null
                          ? `${Math.round(w.adherence * 100)}%`
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Per-patient table */}
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              Patients · {rows.length}
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Patient</th>
                  <th>Clinic</th>
                  <th>Implementor</th>
                  <th>On program</th>
                  <th>Down payment(s)</th>
                  <th>Monthly sub</th>
                  <th>Scheduled payments</th>
                  <th>Paid at clinic</th>
                  <th>Refunds</th>
                  <th>Notes</th>
                  <th className="text-right">RevOS</th>
                  <th className="text-right">Clinic</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={12} className="text-center text-slate-500 py-8">
                      No activity in this period.
                    </td>
                  </tr>
                )}
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="font-medium text-slate-900">{r.name}</td>
                    <td className="text-slate-600">{r.clinic}</td>
                    <td className="text-slate-600">{r.implementor ?? "—"}</td>
                    <td>
                      {r.programWeeks == null ? (
                        <span className="text-slate-400">—</span>
                      ) : r.programActive ? (
                        <span className="badge-green text-[10px]">
                          Wk {r.programWeeks}
                        </span>
                      ) : (
                        <span className="text-xs text-slate-500">
                          {r.programWeeks} wk{r.programWeeks === 1 ? "" : "s"}
                          <span className="text-slate-400"> · ended</span>
                        </span>
                      )}
                    </td>
                    <td>
                      {r.downPayments.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          {r.downPayments.map((d, i) => (
                            <div key={i} className="text-xs">
                              {formatMoneyCents(d.amount)}
                              <span className="text-slate-400">
                                {" "}
                                · {formatDate(d.date)}
                              </span>
                              {d.kind === "installment" && (
                                <span className="badge-indigo ml-1 text-[10px]">
                                  {d.scheduledFor
                                    ? `scheduled for ${formatDateOnly(d.scheduledFor)}`
                                    : "scheduled"}
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      {r.subs.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          {r.subs.map((s, i) => (
                            <div key={i} className="text-xs">
                              {formatMoneyCents(s.amount)}
                              <span className="text-slate-400">{freqLabel(s.freq)}</span>
                              {s.pending ? (
                                <span className="badge-yellow ml-1 text-[10px]">
                                  pending
                                  {s.next
                                    ? ` · ${formatDateOnly(s.next.toISOString().slice(0, 10))}`
                                    : ""}
                                </span>
                              ) : (
                                s.next && (
                                  <span className="text-slate-400">
                                    {" "}
                                    · next{" "}
                                    {formatDateOnly(
                                      s.next.toISOString().slice(0, 10),
                                    )}
                                  </span>
                                )
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      {r.scheduled.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="space-y-1">
                          {r.scheduled.map((s, i) => (
                            <div key={i} className="text-xs space-y-0.5">
                              <span
                                className={
                                  s.status === "active"
                                    ? "badge-green"
                                    : s.status === "completed"
                                      ? "badge-indigo"
                                      : "badge-slate"
                                }
                              >
                                {s.status}
                              </span>
                              {s.oneTime && (
                                <span className="badge-indigo ml-1 text-[10px]">
                                  one-time
                                </span>
                              )}
                              {s.payments.length === 0 ? (
                                <div className="text-slate-400">No dates stored</div>
                              ) : (
                                s.payments.map((p, j) => (
                                  <div key={j}>
                                    <span className="font-medium text-slate-800">
                                      {formatDateOnly(p.date)}
                                    </span>
                                    <span className="text-slate-400">
                                      {" "}
                                      · {formatMoneyCents(p.amount)}
                                      {p.status ? ` · ${p.status}` : ""}
                                    </span>
                                  </div>
                                ))
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      {r.careCredits.length === 0 && r.outsidePayments.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          {r.careCredits.map((c, i) => (
                            <div key={i} className="text-xs">
                              {formatMoneyCents(c.amount)}
                              <span className="text-slate-400"> · {formatDate(c.date)}</span>
                            </div>
                          ))}
                          {r.outsidePayments.map((o, i) => (
                            <div key={`o${i}`} className="text-xs">
                              {formatMoneyCents(o.amount)}
                              <span className="badge-slate ml-1 text-[10px]">{o.method}</span>
                              <span className="text-slate-400"> · {formatDate(o.date)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="text-slate-600">
                      {r.refunds > 0 ? formatMoneyCents(r.refunds) : "—"}
                    </td>
                    <td className="text-slate-500 text-xs max-w-[180px]">
                      {r.notes || "—"}
                    </td>
                    <td className="text-right font-medium text-slate-900">
                      {formatMoneyCents(r.revosProfit)}
                    </td>
                    <td className="text-right text-slate-600">
                      {formatMoneyCents(r.clinicProfit)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Clinic balances & payouts */}
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Clinic balances &amp; payouts
              </h3>
              <p className="text-xs text-slate-500">
                Balance due = clinic share of collected revenue − implementor
                commissions − RevOS&apos;s share of what clinics collected
                themselves − the Automations tier ± the payouts sheet − payouts + invoice payments,
                the payout runs&apos; own numbers (a settled period as its run
                paid it). Once a clinic is on payout runs, its payouts come from
                settling a run, not from &quot;Log payout&quot;.
                Total still owed:{" "}
                <span className="font-medium text-slate-700">
                  {formatMoneyCents(totalBalanceDue)}
                </span>
                {" · "}
                <a href="/admin/payouts" className="text-brand-600 hover:underline print-hidden">
                  Payout runs
                </a>
              </p>
            </div>
            <ClinicPayoutForm
              clinics={clinics.map((c) => ({ id: c.id, name: c.name }))}
              defaultClinicId={clinicId || undefined}
            />
          </div>
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Clinic</th>
                  <th className="text-right">Clinic share collected</th>
                  <th className="text-right">Avg down payment</th>
                  <th className="text-right">Implementor commissions</th>
                  <th className="text-right">Paid at clinic (RevOS take)</th>
                  <th className="text-right">Automations tier</th>
                  <th className="text-right">Sheet</th>
                  <th className="text-right" title="The clinic's share of money the bank took back (counted like refunds), net of reversals">Chargebacks</th>
                  <th className="text-right">Payouts</th>
                  <th className="text-right">Invoice payments</th>
                  <th className="text-right">Balance due</th>
                </tr>
              </thead>
              <tbody>
                {clinicBalances.length === 0 && (
                  <tr>
                    <td colSpan={11} className="text-center text-slate-500 py-6">
                      No clinic activity in this period.
                    </td>
                  </tr>
                )}
                {clinicBalances.map((c) => (
                  <tr key={c.id}>
                    <td className="font-medium text-slate-900">{c.name}</td>
                    <td className="text-right text-slate-600">
                      {formatMoneyCents(c.clinicCollectedShare)}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.avgDownPaymentCents != null ? (
                        <>
                          {formatMoneyCents(c.avgDownPaymentCents)}
                          <span className="text-slate-400 text-xs">
                            {" "}
                            · {c.downCount}
                          </span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.implementorFees > 0 ? `−${formatMoneyCents(c.implementorFees)}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.outsideOwed > 0 ? `−${formatMoneyCents(c.outsideOwed)}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.automations > 0 ? `−${formatMoneyCents(c.automations)}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.adjustments ? `${c.adjustments > 0 ? "+" : "−"}${formatMoneyCents(Math.abs(c.adjustments))}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.chargebacks ? `${c.chargebacks > 0 ? "+" : "−"}${formatMoneyCents(Math.abs(c.chargebacks))}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.payouts > 0 ? `−${formatMoneyCents(c.payouts)}` : "—"}
                    </td>
                    <td className="text-right text-slate-600">
                      {c.invoicePayments > 0 ? `+${formatMoneyCents(c.invoicePayments)}` : "—"}
                    </td>
                    <td className="text-right font-semibold text-slate-900">
                      {formatMoneyCents(c.balanceDue)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {payouts.length > 0 && (
            <div className="border-t border-line">
              <div className="px-5 py-2 text-xs font-medium text-slate-500">
                Payouts in this period
              </div>
              <table className="table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Clinic</th>
                    <th>Note</th>
                    <th className="text-right">Amount</th>
                    <th className="text-right print-hidden">·</th>
                  </tr>
                </thead>
                <tbody>
                  {payouts.map((p) => (
                    <tr key={p.id}>
                      <td className="text-slate-600">{formatDate(p.paidOn)}</td>
                      <td className="text-slate-600">{p.clinic?.name ?? "—"}</td>
                      <td className="text-slate-600">
                        {p.payoutRun ? (
                          <a href={`/admin/payouts/${p.payoutRun.id}`} className="text-brand-600 hover:underline">
                            Payout run {dayOf(p.payoutRun.periodStart)} – {dayOf(p.payoutRun.periodEnd)}
                          </a>
                        ) : p.importBatchId ? (
                          <span>From the revenue workbook{p.note ? ` · ${p.note}` : ""}</span>
                        ) : (
                          p.note || "—"
                        )}
                      </td>
                      <td className="text-right font-medium">
                        {formatMoneyCents(p.amountCents)}
                      </td>
                      <td className="text-right print-hidden">
                        {p.payoutRun ? (
                          <span className="text-xs text-slate-400" title="Reopen the payout run to change it">Run</span>
                        ) : p.importBatchId ? (
                          <span className="text-xs text-slate-400" title="Undo the import to remove it">Import</span>
                        ) : (
                          <DeletePayoutButton id={p.id} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Payouts sheet columns shown in Reports */}
        {sheetCols.length > 0 && (
          <div className="card overflow-hidden">
            <div className="px-5 py-3 border-b border-line">
              <h3 className="text-sm font-semibold text-slate-900">Payouts sheet columns</h3>
              <p className="text-xs text-slate-500">
                The columns added on{" "}
                <a href="/admin/payouts/sheet" className="underline">
                  Payouts → Sheet
                </a>{" "}
                with &quot;Show in Reports&quot;, totalled per clinic for this period (checkboxes counted).
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-xs text-slate-500">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Clinic</th>
                    {sheetCols.map((sc) => (
                      <th key={sc.column.id} className="px-4 py-2 text-right font-medium">
                        {sc.column.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {clinics
                    .filter((c) => sheetCols.some((sc) => sc.byClinic.has(c.id)))
                    .map((c) => (
                      <tr key={c.id} className="border-t border-slate-100">
                        <td className="px-4 py-2">{c.name}</td>
                        {sheetCols.map((sc) => {
                          const v = sc.byClinic.get(c.id) ?? 0;
                          return (
                            <td key={sc.column.id} className="px-4 py-2 text-right tabular-nums">
                              {sc.column.type === "money" ? formatMoneyCents(v) : v.toLocaleString("en-US")}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  <tr className="border-t border-slate-300 font-semibold">
                    <td className="px-4 py-2">Total</td>
                    {sheetCols.map((sc) => {
                      const v = [...sc.byClinic.values()].reduce((a, b) => a + b, 0);
                      return (
                        <td key={sc.column.id} className="px-4 py-2 text-right tabular-nums">
                          {sc.column.type === "money" ? formatMoneyCents(v) : v.toLocaleString("en-US")}
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Advanced costs */}
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Approved supplement &amp; program costs advanced by RevOS
              </h3>
              <p className="text-xs text-slate-500">
                Total {formatMoneyCents(t.advancedCosts)} · subtracted from RevOS profit
              </p>
            </div>
            <AdvancedCostForm clinics={clinics.map((c) => ({ id: c.id, name: c.name }))} />
          </div>
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Clinic</th>
                  <th>Patient</th>
                  <th>Category</th>
                  <th>Description</th>
                  <th className="text-right">Amount</th>
                  <th className="text-right print-hidden">·</th>
                </tr>
              </thead>
              <tbody>
                {allCostsForList.length === 0 && (
                  <tr>
                    <td colSpan={7} className="text-center text-slate-500 py-6">
                      No advanced costs in this period.
                    </td>
                  </tr>
                )}
                {allCostsForList.map((ac) => (
                  <tr key={ac.id}>
                    <td className="text-slate-600">{formatDate(ac.incurredOn)}</td>
                    <td className="text-slate-600">{ac.clinic?.name ?? "—"}</td>
                    <td className="text-slate-600">
                      {ac.customer
                        ? [ac.customer.firstName, ac.customer.lastName]
                            .filter(Boolean)
                            .join(" ") || ac.customer.email || "—"
                        : "Clinic-wide"}
                    </td>
                    <td>
                      <span className="badge-slate capitalize">{ac.category}</span>
                    </td>
                    <td className="text-slate-700">{ac.description}</td>
                    <td className="text-right font-medium">{formatMoneyCents(ac.amountCents)}</td>
                    <td className="text-right print-hidden">
                      <DeleteCostButton id={ac.id} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <p className="text-[11px] text-slate-400">
          Processing fees reflect the customer-facing 3.9% + $0.39 (RevOS revenue) and a
          separate processing cost of 3.9% + $0.39 on the gross. Recurring figures reflect actual
          recurring charges collected in the selected period.
        </p>
      </div>
    </div>
  );
}

function BreakdownRow({
  label,
  value,
  muted,
  negative,
}: {
  label: string;
  value: number;
  muted?: boolean;
  negative?: boolean;
}) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className={muted ? "text-slate-400" : "text-slate-600"}>{label}</span>
      <span
        className={
          negative ? "text-red-600 font-medium" : muted ? "text-slate-400" : "text-slate-900 font-medium"
        }
      >
        {formatMoneyCents(value)}
      </span>
    </div>
  );
}
