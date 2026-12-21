import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { FLOW_DEFAULTS, resolveFlowSettings } from "@/lib/flows/settings";
import { TEMPLATE_KEYS, TEMPLATE_LABEL, TEMPLATE_VARIABLES, VARIABLES } from "@/lib/flows/templates";
import { FlowSettingsClient } from "./settings-client";

export const dynamic = "force-dynamic";

/** Admin → Flows → one clinic: the wording of each flow text, timings, the no-show fee and the desk's call script. */
export default async function ClinicFlowSettingsPage({ params }: { params: Promise<{ clinicId: string }> }) {
  const session = await requireSuperAdmin();
  const { clinicId } = await params;
  const [clinic, row, clinics, all] = await Promise.all([
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { id: true, name: true } }),
    prisma.clinicFlowSettings.findUnique({ where: { clinicId } }),
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.callCenterSettings.findUnique({ where: { id: "default" }, select: { flowTemplatesJson: true } }),
  ]);
  if (!clinic) notFound();
  // "Default" here is the wording every clinic uses (Admin → Flows), else the built-in one.
  const s = resolveFlowSettings(row, all?.flowTemplatesJson);
  await logPageView(session, "ui.admin_flow_settings.view", { targetType: "Clinic", targetId: clinic.id, clinicId: clinic.id }, {
    customTemplates: Object.keys(s.customTemplates).length,
    hasScript: !!s.callScript,
  });

  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/flows" className="text-sm text-indigo-700 underline">
          ← Flows
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-slate-900">Flows at {clinic.name}</h1>
        <p className="text-sm text-slate-500">
          What each automated text says and when the steps happen at this clinic. Anything left on its default follows the
          default if it changes later. Other clinics:{" "}
          {clinics
            .filter((c) => c.id !== clinic.id)
            .map((c, i) => (
              <span key={c.id}>
                {i ? ", " : ""}
                <Link className="underline" href={`/admin/flows/${c.id}`}>
                  {c.name}
                </Link>
              </span>
            ))}
        </p>
      </div>
      <FlowSettingsClient
        clinicId={clinic.id}
        templates={TEMPLATE_KEYS.map((k) => ({
          key: k,
          label: TEMPLATE_LABEL[k],
          body: s.templates[k],
          custom: k in s.customTemplates,
          defaultBody: s.baseTemplates[k],
          variables: TEMPLATE_VARIABLES[k].map((v) => ({ name: v, help: VARIABLES[v] })),
        }))}
        values={{
          preChargeDays: row?.preChargeDays ?? null,
          cardRequestDays: row?.cardRequestDays?.length ? row.cardRequestDays : null,
          cardRequestLookbackDays: row?.cardRequestLookbackDays ?? null,
          lateCancelHours: row?.lateCancelHours ?? null,
          noShowFeeCents: row?.noShowFeeCents ?? null,
          winBackDays: row?.winBackDays ?? null,
          winBackSecondDays: row?.winBackSecondDays ?? null,
          reminderDaysBefore: row?.reminderDaysBefore ?? null,
          reminderMinute: row?.reminderMinute ?? null,
          dayOfMinute: row?.dayOfMinute ?? null,
          callScript: row?.callScript ?? "",
        }}
        defaults={FLOW_DEFAULTS}
      />
    </div>
  );
}
