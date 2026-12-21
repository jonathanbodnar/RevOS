import { requireSuperAdmin } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { logPageView } from "@/lib/page-view";
import { dayInTz } from "@/lib/call-center/time";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import { assignmentOn } from "@/lib/implementors/assignments";
import { flashLinkFor } from "@/lib/implementors/flash-link";
import { ImplementorsClient } from "./implementors-client";

export const dynamic = "force-dynamic";

export default async function ImplementorsPage() {
  const session = await requireSuperAdmin();
  const [implementors, clinics] = await Promise.all([
    prisma.implementor.findMany({
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      include: { _count: { select: { customers: true } }, users: { where: { isActive: true }, select: { email: true } } },
    }),
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const today = dayInTz(new Date(), SCHEDULE_TIMEZONE);
  const todays = await Promise.all(implementors.map((i) => (i.isActive ? assignmentOn(i.id, today) : null)));
  await logPageView(session, "ui.admin_implementors.view", null, {
    implementors: implementors.length,
    withLink: implementors.filter((i) => i.flashLinkEnc).length,
    withUsualClinic: implementors.filter((i) => i.defaultClinicId).length,
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">Implementors</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Each implementor has a usual clinic and their own link to the daily flash form (consults and program revenue
          in one), opened on the clinic they&apos;re at that day. Their calendar moves them for a day or a few. Sales
          are credited through the <code className="text-xs">?implementor=Name</code> tag on a payment link, or on a
          customer profile.
        </p>
      </div>

      <ImplementorsClient
        clinics={clinics}
        implementors={implementors.map((i, n) => ({
          id: i.id,
          name: i.name,
          commissionCents: i.commissionCents,
          isActive: i.isActive,
          customerCount: i._count.customers,
          defaultClinicId: i.defaultClinicId,
          linkUrl: flashLinkFor(i),
          linkUsedAt: i.flashLinkUsedAt?.toISOString() ?? null,
          logins: i.users.filter((u) => !u.email.endsWith("@revosportal.invalid")).length,
          today: todays[n] ? { clinicName: todays[n]!.clinicName, source: todays[n]!.source } : null,
        }))}
      />
    </div>
  );
}
