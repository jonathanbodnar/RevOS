import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireSuperAdmin } from "@/lib/session";
import { logAudit } from "@/lib/audit";
import { unassignedWhere } from "@/lib/default-provider";
import { staffAtClinicWhere } from "@/lib/clinic-membership";
import { automationsState } from "@/lib/payouts/automations";
import { centralDay } from "@/lib/payouts/rules";
import { EditClinicClient } from "./edit-clinic-client";

export default async function EditClinicPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireSuperAdmin();
  const { id } = await params;
  const clinic = await prisma.clinic.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      slug: true,
      logoUrl: true,
      revosDownPaymentSharePct: true,
      implementorFeeCents: true,
      revosRecurringShareCents: true,
      defaultProviderId: true,
    },
  });

  if (!clinic) notFound();

  const [providers, patientCount] = await Promise.all([
    // Providers at this clinic, including those who also work here.
    prisma.user.findMany({
      where: { ...staffAtClinicWhere(clinic.id, "PROVIDER"), isActive: true },
      select: { id: true, name: true, email: true },
      orderBy: [{ name: "asc" }, { email: "asc" }],
    }),
    prisma.customer.count({ where: { clinicId: clinic.id } }),
  ]);
  // A default who was deactivated or moved isn't in the list; show it as unset.
  const defaultProviderId = providers.some((p) => p.id === clinic.defaultProviderId)
    ? clinic.defaultProviderId
    : null;
  const unassignedCount = defaultProviderId
    ? await prisma.customer.count({ where: unassignedWhere(clinic.id, defaultProviderId) })
    : 0;
  const today = centralDay(new Date());
  const automations = await automationsState(clinic.id, today);

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: clinic.id,
    action: "ui.clinic_edit.view",
    targetType: "Clinic",
    targetId: clinic.id,
    metadata: { providers: providers.length, hasDefaultProvider: !!defaultProviderId, unassignedCount, automations: automations.enabled },
  });

  return (
    <EditClinicClient
      clinic={clinic}
      providers={providers}
      defaultProvider={{ providerId: defaultProviderId, unassignedCount, patientCount }}
      automations={automations}
      today={today}
    />
  );
}
