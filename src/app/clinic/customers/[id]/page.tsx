import Link from "next/link";
import { withoutLinkedDuplicates } from "@/lib/linked-card";
import { notFound } from "next/navigation";
import { requireClinicContext, isSuperAdmin } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { customerScopeWhere, patientPageParts } from "@/lib/roles";
import { staffAtClinicWhere } from "@/lib/clinic-membership";
import { logAudit } from "@/lib/audit";
import { decryptField } from "@/lib/encryption";
import { AssignProviders } from "./assign-providers";
import { formatMoneyCents, formatDate, formatCardLabel } from "@/lib/format";
import { PaymentMethods } from "./payment-methods";
import { NewChargeForm } from "./new-charge";
import { NewSubscriptionForm } from "./new-subscription";
import { RefundButton } from "./refund-button";
import { CancelSubscriptionButton } from "./cancel-subscription";
import { SwapCardButton } from "./swap-card-button";
import { RescheduleSubscriptionButton } from "./reschedule-subscription";
import { CancelScheduleButton } from "./cancel-schedule";
import { RescheduleInstallmentButton } from "./reschedule-installment";
import { DeleteCustomerButton } from "./delete-customer-button";
import { HoldsSection } from "./holds-section";
import { CustomerAttribution } from "./customer-attribution";
import { CareCredits } from "./care-credits";
import { OutsidePayments } from "./outside-payments";
import { isOutsideMethod, METHOD_LABEL } from "@/lib/payouts/rules";
import { EditCustomerButton } from "./edit-customer";
import { MergeCustomerButton } from "./merge-customer";
import { MoveClinicButton } from "./move-clinic";
import { InactiveToggleButton } from "./inactive-toggle";
import { CustomerTabs } from "./customer-tabs";
import { NotesFeed } from "./notes-feed";
import { InBodyTab } from "./inbody-tab";
import { ProgramChart, type ChartWeekRow } from "./program-chart";
import { formatDateOnly, parsePaymentsJson } from "@/lib/csv";
import { kgToLbs } from "@/lib/inbody-display";
import { NOTE_MAX_LENGTH, toNoteViews } from "@/lib/customer-notes";
import { loadClinicNotes, notesSourceFor } from "@/lib/schedule/clinic-notes-server";
import { CancelRequestCard } from "./cancel-request";
import { UNDECIDED, requestOutcomeText } from "@/lib/churn/vocab";
import { logPageView } from "@/lib/page-view";
import {
  programWeekOf,
  weekBounds,
  weeksToShow,
  startOfUtcDay,
} from "@/lib/program-week";
import { usMobile } from "@/lib/phone";
import { TEXT_KIND_LABEL, type TextKind } from "@/lib/texting/messages";
import { CustomerTexts } from "./customer-texts";
import { patientDisputes } from "@/lib/disputes/queries";
import { patientHolds } from "@/lib/disputes/billing-hold";
import { BillingHoldControls } from "@/components/billing-hold-controls";
import { DisputesLink } from "./disputes-link";
import { cycleLabel, disputeDay, disputeStatusLabel, isOpenDispute } from "@/lib/disputes/labels";

/**
 * The patient's texts in this clinic (flow texts, and their leads' appointment
 * texts here), newest first. Another clinic's texts to the same person stay
 * with that clinic.
 */
async function loadCustomerTexts(customer: { id: string; phone: string | null }, clinicId: string) {
  const phone = customer.phone ? usMobile(customer.phone) : null;
  const leads = await prisma.lead.findMany({ where: { customerId: customer.id, clinicId }, select: { id: true } });
  const [rows, consent] = await Promise.all([
    prisma.smsMessage.findMany({
      where: {
        clinicId,
        OR: [{ customerId: customer.id }, ...(leads.length ? [{ leadId: { in: leads.map((l) => l.id) } }] : [])],
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    phone ? prisma.smsConsent.findUnique({ where: { phone } }) : Promise.resolve(null),
  ]);
  const agreed = consent && !consent.optedOutAt
    ? [consent.billing && "account texts", consent.appointments && "appointment texts", consent.marketing && "offers"].filter(Boolean).join(", ")
    : "";
  return {
    consent: !phone
      ? "No mobile number on file, so no texts."
      : consent?.optedOutAt
        ? "They replied STOP: no texts."
        : agreed
          ? `Agreed to: ${agreed}.`
          : "They haven't agreed to texts yet (the box on the pay page or the save-card link).",
    texts: rows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      direction: r.direction === "in" ? ("in" as const) : ("out" as const),
      label: TEXT_KIND_LABEL[r.kind as TextKind] ?? r.kind,
      status: r.status === "skipped" && r.skipReason ? `skipped: ${r.skipReason.replace(/_/g, " ")}` : r.status,
      body: decryptField(r.body) ?? "",
    })),
  };
}

const TX_FILTERS = ["paid", "pending", "failed", "refunded"] as const;
type TxFilter = (typeof TX_FILTERS)[number];

export default async function CustomerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tx?: string; tab?: string }>;
}) {
  const { id } = await params;
  const { tx, tab } = await searchParams;
  const txFilter = TX_FILTERS.includes(tx as TxFilter) ? (tx as TxFilter) : null;
  // The front desk opens any patient at the clinic, to take their payment.
  const { session } = await requireClinicContext({ allowFrontDesk: true });
  const clinicId = session.user.effectiveClinicId as string;
  const canPerformSensitiveActions = isSuperAdmin(session);
  // What this role's version of the page has (the routes check the same).
  // The front desk gets cards, holds, the one-time charge and transactions:
  // their page doesn't even load the patient's notes, chart, scans or plans.
  const show = patientPageParts(session.user.originalRole);
  const none = { where: { id: { in: [] as string[] } } };

  // Providers can only open their assigned patients.
  const customer = await prisma.customer.findFirst({
    where: { id, ...customerScopeWhere(session.user, clinicId) },
    include: {
      clinic: { select: { name: true } },
      paymentMethods: {
        where: { isActive: true },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      },
      charges: {
        orderBy: { createdAt: "desc" },
        take: 50,
        include: {
          paymentMethod: { select: { sourceType: true, lastDigits: true } },
        },
      },
      subscriptions: show.plans ? { orderBy: { createdAt: "desc" } } : none,
      schedules: show.plans ? { orderBy: { createdAt: "desc" } } : none,
      careCredits: { orderBy: { collectedOn: "desc" } },
      outsidePayments: { orderBy: { collectedOn: "desc" }, include: { implementor: { select: { name: true } } } },
      inbodyTests: show.clinical ? { orderBy: [{ testedAt: "desc" }, { createdAt: "desc" }], take: 20 } : none,
      chartWeeks: show.clinical ? true : none,
      notes: {
        where: show.clinical ? { deletedAt: null } : none.where,
        orderBy: { createdAt: "desc" },
        select: { id: true, body: true, authorId: true, createdAt: true },
      },
      providerAssignments: { select: { providerId: true } },
    },
  });
  if (!customer) notFound();
  // One row per card: a pre-Dec-2026 duplicate of a linked card isn't shown (linked-card.ts).
  const cards = withoutLinkedDuplicates(customer.paymentMethods);

  // Transactions card rows: real charges only (holds render separately), with
  // an optional ?tx= status filter from the card's chips.
  const visibleCharges = customer.charges.filter(
    (c) =>
      !["authorized", "voided"].includes(c.status) &&
      (!txFilter || c.status === txFilter),
  );

  // HIPAA read-access logging: record who opened this patient's chart (and
  // which version of the page they got). Never throws (logAudit swallows
  // errors).
  // Clinic admins can move a subscription to a new card (after a decline);
  // rescheduling and cancelling stay with super admins.
  const canSwapCard =
    canPerformSensitiveActions || session.user.originalRole === "CLINIC_ADMIN";
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "customer.view",
    targetType: "Customer",
    targetId: customer.id,
    metadata: { view: show.view },
  });
  // Card disputes (chargebacks) from Fortis: a banner on top, a badge on the charge.
  const disputes = await patientDisputes(customer.id);
  const disputedCharges = new Set(disputes.map((d) => d.chargeId).filter((x): x is string => !!x));
  if (disputes.length) {
    await logPageView(
      session,
      "ui.patient.dispute_banner.view",
      { targetType: "Customer", targetId: customer.id, clinicId },
      { count: disputes.length, open: disputes.filter(isOpenDispute).length, view: show.view },
    );
  }
  // Billing held for a card dispute: plans on hold and blocked cards (super admins resume and unblock).
  const holds = (await patientHolds([customer.id])).get(customer.id) ?? { plans: [], cards: [] };
  const blockedCards = holds.cards.filter((c) => c.blocked).length;
  if (holds.plans.length || blockedCards) {
    await logPageView(
      session,
      "ui.patient.billing_hold.view",
      { targetType: "Customer", targetId: customer.id, clinicId },
      { plans: holds.plans.length, blockedCards, canResume: canPerformSensitiveActions, view: show.view },
    );
  }
  // Billing staff see the patient's texts; providers and the front desk don't need them.
  const customerTexts = show.texts ? await loadCustomerTexts(customer, customer.clinicId ?? clinicId) : null;

  // Providers available to assign (clinic admins / super admin only),
  // including providers whose home is another clinic but who also work here.
  const clinicProviders = !show.assignProviders
    ? []
    : await prisma.user.findMany({
        where: { ...staffAtClinicWhere(clinicId, "PROVIDER"), isActive: true },
        orderBy: { name: "asc" },
        select: { id: true, name: true, email: true },
      });
  const assignedProviderIds = customer.providerAssignments.map((a) => a.providerId);

  // Other patients in this clinic — used as reassign targets for saved cards
  // (super-admin only). Kept lightweight (id + label).
  const otherCustomers = canPerformSensitiveActions
    ? (
        await prisma.customer.findMany({
          where: { clinicId, id: { not: customer.id } },
          orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
          select: { id: true, firstName: true, lastName: true, email: true },
          take: 1000,
        })
      ).map((c) => ({
        id: c.id,
        label:
          [c.firstName, c.lastName].filter(Boolean).join(" ").trim() ||
          c.email ||
          c.id,
      }))
    : [];

  // Implementor options (super-admin attribution UI only).
  const implementors = canPerformSensitiveActions
    ? await prisma.implementor.findMany({
        where: { isActive: true },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      })
    : [];

  // Other clinics — move-patient targets (super-admin only).
  const otherClinics = canPerformSensitiveActions
    ? await prisma.clinic.findMany({
        where: { isActive: true, id: { not: clinicId } },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      })
    : [];

  // Customer-specific update-card link, if one already exists. The
  // PaymentMethods component lazy-mints one on demand if not.
  const existingUpdateCardLink = await prisma.checkoutSession.findFirst({
    where: {
      clinicId,
      customerId: customer.id,
      mode: "save_card",
      status: "open",
    },
    orderBy: { createdAt: "desc" },
    select: { url: true },
  });

  const fullName =
    [customer.firstName, customer.lastName].filter(Boolean).join(" ") ||
    customer.email ||
    "Customer";

  const notes = show.clinical ? await toNoteViews(customer.notes, session.user) : [];
  // Visit notes from the clinic's CRM (read-only), and whether it can send more.
  const [clinicNotes, notesSource] = await Promise.all([
    show.clinical ? loadClinicNotes(customer.id, clinicId) : [],
    show.clinical ? notesSourceFor(clinicId) : null,
  ]);

  // Cancel request card: one waiting for a decision, else the latest.
  const cancelRequest = !show.cancelRequest
    ? null
    : ((await prisma.cancellationRequest.findFirst({
        where: { customerId: customer.id, status: { in: [...UNDECIDED] } },
        orderBy: { receivedAt: "desc" },
      })) ??
      (await prisma.cancellationRequest.findFirst({
        where: { customerId: customer.id },
        orderBy: { receivedAt: "desc" },
      })));
  const canForwardCancel = ["SUPER_ADMIN", "CLINIC_ADMIN", "PROVIDER"].includes(session.user.originalRole);
  if (cancelRequest) {
    await logPageView(
      session,
      "ui.customer_cancel_request.view",
      { targetType: "CancellationRequest", targetId: cancelRequest.id, clinicId },
      { status: cancelRequest.status, outcome: cancelRequest.outcome },
    );
  }

  const inbodyTests = customer.inbodyTests.map((t) => ({
    id: t.id,
    testedAt: t.testedAt ? t.testedAt.toISOString() : null,
    equip: t.equip,
    equipSerial: t.equipSerial,
    deviceType: t.deviceType,
    account: t.account,
    resultStatus: t.resultStatus,
    matchStatus: t.matchStatus,
    fetchError: t.fetchError,
    weightKg: t.weightKg,
    totalBodyWaterKg: t.totalBodyWaterKg,
    dryLeanMassKg: t.dryLeanMassKg,
    skeletalMuscleMassKg: t.skeletalMuscleMassKg,
    bodyFatMassKg: t.bodyFatMassKg,
    bmi: t.bmi,
    percentBodyFat: t.percentBodyFat,
    segLeanRightArmKg: t.segLeanRightArmKg,
    segLeanLeftArmKg: t.segLeanLeftArmKg,
    segLeanTrunkKg: t.segLeanTrunkKg,
    segLeanRightLegKg: t.segLeanRightLegKg,
    segLeanLeftLegKg: t.segLeanLeftLegKg,
    segLeanRightArmPct: t.segLeanRightArmPct,
    segLeanLeftArmPct: t.segLeanLeftArmPct,
    segLeanTrunkPct: t.segLeanTrunkPct,
    segLeanRightLegPct: t.segLeanRightLegPct,
    segLeanLeftLegPct: t.segLeanLeftLegPct,
    visceralFatLevel: t.visceralFatLevel,
  }));

  // ── Program chart week rows ────────────────────────────────────────────
  // Anchor week 1 on the signed date, else the earliest money actually
  // collected, so week numbers match the reporting "week N" and InBody scans.
  // The earliest charge must come from a dedicated query — the customer's
  // `charges` include is capped at 50 (newest first), so a long-tenured
  // patient's true first payment isn't in that window. No chart for the front
  // desk (no rows, no query).
  const now = new Date();
  const firstPaidCharge = customer.programSignedOn || !show.clinical
    ? null
    : await prisma.charge.findFirst({
        where: {
          customerId: customer.id,
          status: { in: ["paid", "refunded", "pending"] },
        },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      });
  const rawAnchor = customer.programSignedOn ?? firstPaidCharge?.createdAt ?? null;
  // Day-align so week bounds match the date labels and scan buckets.
  const chartAnchor = rawAnchor ? startOfUtcDay(rawAnchor) : null;
  const signedDateStr = customer.programSignedOn
    ? customer.programSignedOn.toISOString().slice(0, 10)
    : null;
  const currentWeek = chartAnchor ? programWeekOf(chartAnchor, now) : 0;
  const chartByWeek = new Map(customer.chartWeeks.map((w) => [w.weekNumber, w]));
  const weekCount = !show.clinical
    ? 0
    : weeksToShow(
        chartAnchor,
        now,
        customer.chartWeeks.map((w) => w.weekNumber),
      );
  // Scans with a real test date, for matching into week buckets.
  const datedScans = customer.inbodyTests
    .filter((t) => t.testedAt)
    .map((t) => ({
      id: t.id,
      at: t.testedAt as Date,
      bmi: t.bmi,
      pbf: t.percentBodyFat,
      weightKg: t.weightKg,
    }));
  const chartWeekRows: ChartWeekRow[] = [];
  for (let wk = 1; wk <= weekCount; wk++) {
    const row = chartByWeek.get(wk);
    let rangeLabel = "—";
    let scan: ChartWeekRow["scan"] = null;
    if (chartAnchor) {
      const { start, end } = weekBounds(chartAnchor, wk);
      const endDisplay = new Date(end.getTime() - 24 * 60 * 60 * 1000);
      rangeLabel = `${formatDateOnly(start.toISOString().slice(0, 10))} – ${formatDateOnly(endDisplay.toISOString().slice(0, 10))}`;
      // datedScans is newest-first; the first match in a week is the latest
      // scan that week. Note when a week has more than one.
      const inWeek = datedScans.filter((x) => x.at >= start && x.at < end);
      const s = inWeek[0];
      if (s) {
        const parts = [
          s.weightKg != null ? `${kgToLbs(s.weightKg).toFixed(1)} lbs` : null,
          s.bmi != null ? `${s.bmi.toFixed(1)} BMI` : null,
          s.pbf != null ? `${s.pbf.toFixed(1)}% BF` : null,
        ].filter(Boolean);
        const summary = parts.join(" · ") || "scan on file";
        scan = {
          id: s.id,
          dateLabel: formatDate(s.at),
          summary: inWeek.length > 1 ? `${summary} · +${inWeek.length - 1} more` : summary,
        };
      }
    }
    chartWeekRows.push({
      weekNumber: wk,
      rangeLabel,
      scheduled: row?.scheduled ?? false,
      completed: row?.completed ?? false,
      notes: decryptField(row?.progressNotes) ?? "",
      isCurrent: chartAnchor != null && wk === currentWeek,
      isFuture: chartAnchor != null && wk > currentWeek,
      scan,
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <Link
            href="/clinic/customers"
            className="text-xs text-slate-500 hover:underline"
          >
            ← All customers
          </Link>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">
            {fullName}
            {!customer.isActive && (
              <span className="ml-2 badge-slate align-middle text-xs font-medium">
                inactive
              </span>
            )}
          </h2>
          <p className="text-sm text-slate-500">
            {customer.email || "—"} · {customer.phone || "—"}
          </p>
        </div>
        {canPerformSensitiveActions && (
          <div className="flex items-center gap-2">
            <EditCustomerButton
              customerId={customer.id}
              initial={{
                firstName: customer.firstName,
                lastName: customer.lastName,
                email: customer.email,
                phone: customer.phone,
              }}
            />
            <InactiveToggleButton
              customerId={customer.id}
              isActive={customer.isActive}
            />
            <MergeCustomerButton
              customerId={customer.id}
              otherCustomers={otherCustomers}
            />
            <MoveClinicButton
              customerId={customer.id}
              customerName={fullName}
              currentClinicName={customer.clinic?.name ?? "this clinic"}
              clinics={otherClinics}
            />
            <DeleteCustomerButton customerId={customer.id} customerName={fullName} />
          </div>
        )}
      </div>

      {disputes.length > 0 && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <div className="font-semibold">
            Disputed charge{disputes.length === 1 ? "" : "s"}
            {disputes.some(isOpenDispute) ? " · open with the bank" : ""}
          </div>
          <ul className="mt-1 space-y-0.5">
            {disputes.map((d) => (
              <li key={d.id}>
                {formatMoneyCents(d.amountCents)} charged {disputeDay(d.transactionOn)} · {d.reason ?? "no reason given"} ·{" "}
                {disputeStatusLabel(d.status)} (received {disputeDay(d.receivedOn)})
                {d.cycle > 1 ? ` · ${cycleLabel(d.cycle)} case` : ""}
              </li>
            ))}
          </ul>
          <div className="mt-1 text-xs text-red-800">
            The patient disputed {disputes.length === 1 ? "this charge" : "these charges"} with their bank. Billing answers disputes in
            Fortis{canPerformSensitiveActions ? (
              <>
                {" "}
                (<DisputesLink open={disputes.filter((d) => d.status === "OPEN").length} />)
              </>
            ) : null}
            .
          </div>
        </div>
      )}

      <BillingHoldControls where="patient" plans={show.plans ? holds.plans : []} cards={holds.cards} canResume={canPerformSensitiveActions} canUnblock={canPerformSensitiveActions} />

      {/* Clinical tabs only for roles that use them: the front desk gets the
          billing overview alone, with no tab bar. */}
      <CustomerTabs
        initialTab={tab}
        notesCount={notes.length + clinicNotes.length}
        notes={
          show.clinical ? (
            <NotesFeed
              customerId={customer.id}
              initialNotes={notes}
              maxLength={NOTE_MAX_LENGTH}
              clinicNotes={clinicNotes}
              notesSource={notesSource?.label ?? null}
            />
          ) : null
        }
        inbodyCount={inbodyTests.length}
        inbody={show.clinical ? <InBodyTab tests={inbodyTests} /> : null}
        chart={
          show.clinical ? (
            <ProgramChart
              customerId={customer.id}
              signedDate={signedDateStr}
              initialWeeks={chartWeekRows}
              canEdit
            />
          ) : null
        }
        overview={
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          <PaymentMethods
            customerId={customer.id}
            existingUpdateCardUrl={existingUpdateCardLink?.url ?? null}
            canRemoveCard={canPerformSensitiveActions}
            canReassign={canPerformSensitiveActions}
            canSetDefault={show.setDefaultCard}
            otherCustomers={otherCustomers}
            methods={cards.map((m) => ({
              id: m.id,
              fortisLinked: !!m.fortisAccountVaultId,
              sourceType: m.sourceType,
              lastDigits: m.lastDigits,
              nameHolder: m.nameHolder,
              isDefault: m.isDefault,
              expMonth: m.expMonth,
              expYear: m.expYear,
              blocked: !!m.blockedAt,
            }))}
          />

          {/* Holds — authorized-only charges */}
          <HoldsSection
            customerId={customer.id}
            holds={customer.charges
              .filter((c) => ["authorized", "voided"].includes(c.status))
              .map((c) => ({
                id: c.id,
                amountCents: c.amountCents,
                status: c.status,
                description: c.description,
                createdAt: c.createdAt,
              }))}
            methods={cards.map((m) => ({
              id: m.id,
              label: formatMethodLabel(m),
              sourceType: m.sourceType,
            }))}
          />

          <div className="card-pad">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Transactions
              </h3>
              <div className="flex items-center gap-1.5 text-xs">
                <Link
                  href={`/clinic/customers/${customer.id}`}
                  className={txFilter ? "btn-ghost px-2 py-0.5" : "btn-primary px-2 py-0.5"}
                >
                  All
                </Link>
                {TX_FILTERS.map((s) => (
                  <Link
                    key={s}
                    href={`/clinic/customers/${customer.id}?tx=${s}`}
                    className={txFilter === s ? "btn-primary px-2 py-0.5" : "btn-ghost px-2 py-0.5"}
                  >
                    {s[0].toUpperCase() + s.slice(1)}
                  </Link>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Amount</th>
                    <th>Card</th>
                    <th>Status</th>
                    <th>Description</th>
                    <th>When</th>
                    <th className="text-right pr-3">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCharges.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-center text-slate-500 py-6">
                        {txFilter ? `No ${txFilter} transactions.` : "No transactions yet."}
                      </td>
                    </tr>
                  )}
                  {visibleCharges.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <div className="font-medium">
                          {formatMoneyCents(c.amountCents)}
                        </div>
                        {c.refundedCents > 0 && (
                          <div className="text-xs text-slate-500">
                            refunded {formatMoneyCents(c.refundedCents)}
                          </div>
                        )}
                      </td>
                      <td className="text-slate-600 text-xs whitespace-nowrap">
                        {formatCardLabel(c.paymentMethod) ?? (
                          <span className="text-slate-400" title="Card details unavailable">—</span>
                        )}
                      </td>
                      <td>
                        <span
                          className={
                            c.status === "paid"
                              ? "badge-green"
                              : c.status === "refunded"
                                ? "badge-slate"
                                : c.status === "failed"
                                  ? "badge-red"
                                  : "badge-yellow"
                          }
                        >
                          {c.status}
                        </span>
                        {disputedCharges.has(c.id) && (
                          <span className="badge-red ml-1" title="The patient disputed this charge with their bank (see the banner above).">
                            Disputed
                          </span>
                        )}
                      </td>
                      <td className="text-slate-600">{c.description || "—"}</td>
                      <td className="text-slate-500 text-xs">
                        {formatDate(c.createdAt)}
                      </td>
                      <td className="text-right pr-3">
                        {canPerformSensitiveActions &&
                          c.status !== "refunded" &&
                          c.refundedCents < c.amountCents && (
                            <RefundButton
                              chargeId={c.id}
                              maxCents={c.amountCents - c.refundedCents}
                              originalCents={c.amountCents}
                            />
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Plans: subscriptions and payment schedules (not the front desk's). */}
          {show.plans && (
          <>
          <div className="card-pad">
            <h3 className="text-sm font-semibold text-slate-900 mb-3">
              Subscriptions
            </h3>
            <table className="table">
              <thead>
                <tr>
                  <th>Amount</th>
                  <th>Frequency</th>
                  <th>Card</th>
                  <th>Status</th>
                  <th>Next</th>
                  <th className="text-right pr-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {customer.subscriptions.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-center text-slate-500 py-6">
                      No subscriptions.
                    </td>
                  </tr>
                )}
                {customer.subscriptions.map((s) => (
                  <tr key={s.id}>
                    <td>{formatMoneyCents(s.amountCents)}</td>
                    <td className="capitalize">{s.frequency}</td>
                    <td className="text-slate-600 text-xs">
                      {methodCardLabel(s.paymentMethodId, customer.paymentMethods)}
                    </td>
                    <td>
                      <span
                        className={
                          s.status === "active" ? "badge-green" : "badge-slate"
                        }
                      >
                        {s.status}
                      </span>
                      {s.status === "active" && s.heldAt && (
                        <span className="badge-yellow ml-1" title="The bank has a dispute on the card: RevOS isn't charging this plan until someone resumes it.">
                          On hold — card disputed
                        </span>
                      )}
                    </td>
                    <td className="text-slate-500 text-xs">
                      {s.nextPaymentOn
                        ? formatDateOnly(s.nextPaymentOn.toISOString().slice(0, 10))
                        : "—"}
                    </td>
                    <td className="text-right pr-3">
                      {s.status === "active" && canSwapCard && (
                        <div className="flex items-center justify-end gap-1">
                          {canPerformSensitiveActions && (
                            <RescheduleSubscriptionButton
                              subscriptionId={s.id}
                              currentNextPaymentOn={
                                s.nextPaymentOn
                                  ? s.nextPaymentOn.toISOString()
                                  : null
                              }
                            />
                          )}
                          <SwapCardButton
                            subscriptionId={s.id}
                            currentPaymentMethodId={s.paymentMethodId}
                            methods={cards.map((m) => ({
                              id: m.id,
                              label: formatMethodLabel(m),
                            }))}
                          />
                          {canPerformSensitiveActions && (
                            <CancelSubscriptionButton subscriptionId={s.id} />
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card-pad">
            <div className="flex items-baseline justify-between mb-1">
              <h3 className="text-sm font-semibold text-slate-900">
                Installment plans &amp; scheduled payments
              </h3>
              {customer.schedules.length > 0 && (
                <p className="text-xs text-slate-400">
                  Refund individual paid installments from the Transactions
                  list above.
                </p>
              )}
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Total</th>
                  <th>Paid</th>
                  <th>Status</th>
                  <th>Scheduled dates</th>
                  <th>Description</th>
                  <th>Started</th>
                  <th className="text-right pr-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {customer.schedules.length === 0 && (
                  <tr>
                    <td colSpan={7} className="text-center text-slate-500 py-6">
                      No installment plans.
                    </td>
                  </tr>
                )}
                {customer.schedules.map((s) => {
                  const payments = parsePaymentsJson(s.paymentsJson);
                  return (
                  <tr key={s.id}>
                    <td className="font-medium">
                      {formatMoneyCents(s.totalAmountCents)}
                    </td>
                    <td className="text-slate-600">
                      {formatMoneyCents(s.paidAmountCents)}
                      <span className="text-slate-400">
                        {" "}
                        / {formatMoneyCents(s.totalAmountCents)}
                      </span>
                    </td>
                    <td>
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
                      {s.status === "active" && s.heldAt && (
                        <span className="badge-yellow ml-1" title="The bank has a dispute on the card: RevOS isn't charging this plan until someone resumes it.">
                          On hold — card disputed
                        </span>
                      )}
                      {payments.length === 1 &&
                        s.totalAmountCents === Math.round(payments[0].amount) && (
                          <span className="badge-indigo ml-1 text-[10px]">
                            one-time
                          </span>
                        )}
                    </td>
                    <td className="text-slate-600 text-xs">
                      {payments.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          {payments.map((p, i) => (
                            <div key={i}>
                              <span className="font-medium text-slate-800">
                                {formatDateOnly(p.date)}
                              </span>
                              <span className="text-slate-400">
                                {" "}
                                · {formatMoneyCents(p.amount)}
                                {p.status ? ` · ${p.status}` : ""}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="text-slate-600">{s.description || "—"}</td>
                    <td className="text-slate-500 text-xs">
                      {formatDate(s.createdAt)}
                    </td>
                    <td className="text-right pr-3">
                      {s.status === "active" && canPerformSensitiveActions && (
                        <div className="flex items-center justify-end gap-1">
                          <RescheduleInstallmentButton scheduleId={s.id} />
                          <CancelScheduleButton scheduleId={s.id} />
                        </div>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
          )}
        </div>

        <div className="space-y-6">
          {show.cancelRequest && (
            <CancelRequestCard
              customerId={customer.id}
              statusText={cancelRequest ? requestOutcomeText(cancelRequest) : null}
              undecided={!!cancelRequest && (UNDECIDED as readonly string[]).includes(cancelRequest.status)}
              canForward={canForwardCancel}
              isStaff={canPerformSensitiveActions}
            />
          )}
          {show.assignProviders && (
            <AssignProviders
              customerId={customer.id}
              providers={clinicProviders.map((p) => ({
                id: p.id,
                label:
                  p.name || p.email || p.id,
              }))}
              assignedIds={assignedProviderIds}
            />
          )}
          {canPerformSensitiveActions && (
            <CustomerAttribution
              customerId={customer.id}
              implementors={implementors}
              currentImplementorId={customer.implementorId}
              currentNotes={decryptField(customer.paymentNotes)}
            />
          )}
          {canPerformSensitiveActions && (
            <CareCredits
              customerId={customer.id}
              entries={customer.careCredits.map((cc) => ({
                id: cc.id,
                amountCents: cc.amountCents,
                collectedOn: cc.collectedOn.toISOString(),
                note: cc.note,
                source: cc.source,
              }))}
            />
          )}
          {canPerformSensitiveActions && (
            <OutsidePayments
              customerId={customer.id}
              implementors={implementors}
              defaultImplementorId={customer.implementorId}
              entries={customer.outsidePayments.map((op) => ({
                id: op.id,
                amountCents: op.amountCents,
                collectedOn: op.collectedOn.toISOString(),
                method: op.method,
                methodLabel: isOutsideMethod(op.method) ? METHOD_LABEL[op.method] : op.method,
                implementorName: op.implementor?.name ?? null,
                note: op.note,
              }))}
            />
          )}
          <NewChargeForm
            customerId={customer.id}
            methods={cards.map((m) => ({
              id: m.id,
              label: formatMethodLabel(m),
            }))}
            canSchedule={show.scheduleCharge}
          />
          {show.plans && (
            <NewSubscriptionForm
              customerId={customer.id}
              methods={cards.map((m) => ({
                id: m.id,
                label: formatMethodLabel(m),
              }))}
            />
          )}
          {customerTexts && (
            <CustomerTexts customerId={customer.id} texts={customerTexts.texts} consent={customerTexts.consent} />
          )}
        </div>
          </div>
        }
      />
    </div>
  );
}

function formatMethodLabel(m: {
  sourceType: string;
  lastDigits: string | null;
  nameHolder: string | null;
}) {
  const type = m.sourceType === "ach" ? "Bank" : "Card";
  return `${type} •••• ${m.lastDigits ?? "????"} ${m.nameHolder ? `(${m.nameHolder})` : ""}`.trim();
}

function methodCardLabel(
  paymentMethodId: string | null,
  methods: { id: string; sourceType: string; lastDigits: string | null }[],
) {
  if (!paymentMethodId) return "—";
  const m = methods.find((x) => x.id === paymentMethodId);
  if (!m) return "—";
  const type = m.sourceType === "ach" ? "Bank" : "Card";
  return `${type} •••• ${m.lastDigits ?? "????"}`;
}
