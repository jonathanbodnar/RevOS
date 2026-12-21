import Link from "next/link";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { loadTextingSettings } from "@/lib/texting/send";
import { pushList } from "@/lib/flows/push";
import { canCheckFee, FEE_KIND_LABEL, FEE_STATUS_LABEL } from "@/lib/flows/noshow";
import { FLOW_HELP, FLOW_KEYS, FLOW_LABEL, isFlowKey } from "@/lib/flows/settings";
import { FlowsClient, type FlowsData } from "./flows-client";
import { FlowTextsClient } from "./flow-texts-client";
import { parseTemplates } from "@/lib/flows/settings";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS } from "@/lib/flows/templates";

export const dynamic = "force-dynamic";

const name = (c: { firstName: string | null; lastName: string | null } | null | undefined) =>
  [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || "(no name)";

/**
 * Admin → Flows: the automated patient flows. Which are on at each clinic,
 * who's in Push and getting card requests, who's in win-back, the no-show
 * fees waiting for approval, and the latest flow texts.
 */
export default async function FlowsPage() {
  const session = await requireSuperAdmin();
  const now = new Date();
  const [texting, clinics, settings, push, enrollments, fees, events, accountConsents, allClinics] = await Promise.all([
    loadTextingSettings(),
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.clinicFlowSettings.findMany({ select: { clinicId: true, pausedFlows: true, updatedAt: true } }),
    pushList({ now }),
    prisma.flowEnrollment.findMany({
      where: { OR: [{ status: "active" }, { updatedAt: { gte: new Date(now.getTime() - 60 * 86400_000) } }] },
      orderBy: [{ status: "asc" }, { nextAt: "asc" }],
      take: 500,
    }),
    prisma.noShowFee.findMany({
      where: { OR: [{ status: { in: ["pending", "declined", "unknown", "charging"] } }, { updatedAt: { gte: new Date(now.getTime() - 30 * 86400_000) } }] },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.flowEvent.findMany({ orderBy: { createdAt: "desc" }, take: 60 }),
    prisma.smsConsent.count({ where: { billing: true, optedOutAt: null } }),
    prisma.callCenterSettings.findUnique({ where: { id: "default" }, select: { flowTemplatesJson: true } }),
  ]);
  const allClinicsCustom = parseTemplates(allClinics?.flowTemplatesJson);

  const customerIds = new Set<string>([
    ...push.map((p) => p.customerId),
    ...enrollments.map((e) => e.customerId),
    ...fees.map((f) => f.customerId).filter((x): x is string => !!x),
    ...events.map((e) => e.customerId).filter((x): x is string => !!x),
  ]);
  const leadIds = fees.filter((f) => !f.customerId).map((f) => f.leadId);
  const [customers, leads] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: [...customerIds] } }, select: { id: true, firstName: true, lastName: true, clinicId: true } }),
    leadIds.length ? prisma.lead.findMany({ where: { id: { in: leadIds } }, select: { id: true, firstName: true, lastName: true } }) : Promise.resolve([]),
  ]);
  const byCustomer = new Map(customers.map((c) => [c.id, c]));
  const byLead = new Map(leads.map((l) => [l.id, l]));
  const clinicName = new Map(clinics.map((c) => [c.id, c.name]));
  const pausedBy = new Map(settings.map((s) => [s.clinicId, s.pausedFlows.filter(isFlowKey)]));
  const requestFor = new Map(enrollments.filter((e) => e.flow === "card_request").map((e) => [e.customerId, e]));

  await logPageView(session, "ui.admin_flows.view", null, {
    texting: texting.smsEnabled,
    push: push.length,
    winBackActive: enrollments.filter((e) => e.flow === "winback" && e.status === "active").length,
    feesPending: fees.filter((f) => f.status === "pending").length,
    allClinicsTextsChanged: Object.keys(allClinicsCustom).length,
  });

  const data: FlowsData = {
    texting: { on: texting.smsEnabled, offers: texting.marketingEnabled, accountConsents },
    flows: FLOW_KEYS.map((k) => ({ key: k, label: FLOW_LABEL[k], help: FLOW_HELP[k] })),
    clinics: clinics.map((c) => ({ id: c.id, name: c.name, paused: pausedBy.get(c.id) ?? [] })),
    push: push.map((p) => {
      const en = requestFor.get(p.customerId);
      return {
        customerId: p.customerId,
        clinicId: p.clinicId,
        clinic: p.clinicId ? clinicName.get(p.clinicId) ?? "" : "",
        name: p.name,
        via: p.via,
        soldAt: p.soldAt.toISOString(),
        daysWaiting: p.daysWaiting,
        requestsSent: en ? en.step : 0,
        nextRequestAt: en?.status === "active" ? en.nextAt?.toISOString() ?? null : null,
      };
    }),
    winBack: enrollments
      .filter((e) => e.flow === "winback")
      .map((e) => ({
        id: e.id,
        customerId: e.customerId,
        clinicId: e.clinicId,
        clinic: e.clinicId ? clinicName.get(e.clinicId) ?? "" : "",
        name: name(byCustomer.get(e.customerId)),
        endedAt: e.startedAt.toISOString(),
        step: e.step,
        nextAt: e.nextAt?.toISOString() ?? null,
        status: e.status,
        stopReason: e.stopReason,
      })),
    fees: fees.map((f) => ({
      id: f.id,
      clinic: clinicName.get(f.clinicId) ?? "",
      name: f.customerId ? name(byCustomer.get(f.customerId)) : name(byLead.get(f.leadId)),
      customerId: f.customerId,
      kind: FEE_KIND_LABEL[f.kind] ?? f.kind,
      amountCents: f.amountCents,
      apptAt: f.apptAt.toISOString(),
      status: f.status,
      statusLabel: FEE_STATUS_LABEL[f.status] ?? f.status,
      error: f.error,
      canCheck: canCheckFee(f, now),
    })),
    events: events.map((e) => ({
      id: e.id,
      flow: isFlowKey(e.flow) ? FLOW_LABEL[e.flow] : e.flow,
      status: e.status,
      detail: e.detail,
      at: e.createdAt.toISOString(),
      name: e.customerId ? name(byCustomer.get(e.customerId)) : "",
      clinic: e.clinicId ? clinicName.get(e.clinicId) ?? "" : "",
    })),
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Flows</h1>
        <p className="text-sm text-slate-500">
          The automated patient flows. Premier Wellness texts patients as their billing partner, asks for a card when a
          sale has none, wins back patients whose plan ended, and holds no-show fees for approval. Each clinic&apos;s
          wording and timing is in its <Link className="underline" href={clinics[0] ? `/admin/flows/${clinics[0].id}` : "/admin/flows"}>settings</Link>.
        </p>
      </div>
      <FlowsClient data={data} />
      <FlowTextsClient
        keys={[...TEMPLATE_KEYS]}
        templates={{ ...DEFAULT_TEMPLATES, ...allClinicsCustom }}
        custom={Object.keys(allClinicsCustom) as (typeof TEMPLATE_KEYS)[number][]}
      />
    </div>
  );
}
