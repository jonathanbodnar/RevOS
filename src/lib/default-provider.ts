import { prisma } from "./prisma";
import { roleAtClinic } from "./clinic-membership";

/**
 * A clinic's default provider (`Clinic.defaultProviderId`).
 *
 * A PROVIDER sees only the patients assigned to them (`customerScopeWhere` in
 * roles.ts), and assignments used to be made one patient at a time — so a
 * provider like Amber saw nothing until someone ticked a box on every profile,
 * and was made a clinic admin instead, which opened billing pages she doesn't
 * need. With a default set, every patient who lands in the clinic is assigned
 * to that provider automatically, and `assignDefaultProviderToAll` catches up
 * everyone already there. Assignments stay ordinary rows, so any patient's
 * providers can still be changed on their profile.
 */

/**
 * The clinic's default provider, if it is still an active PROVIDER at that
 * clinic (their home clinic, or a clinic they also work at as a provider). A
 * provider who was deactivated, moved or removed from the clinic keeps the
 * setting until someone changes it, but stops receiving patients.
 */
export async function activeDefaultProvider(
  clinicId: string,
): Promise<{ id: string; name: string | null; email: string } | null> {
  const clinic = await prisma.clinic.findUnique({
    where: { id: clinicId },
    select: {
      defaultProvider: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          clinicId: true,
          clinicMemberships: { where: { clinicId }, select: { clinicId: true, role: true } },
        },
      },
    },
  });
  const p = clinic?.defaultProvider;
  if (!p || !isUsableDefault(p, clinicId)) return null;
  return { id: p.id, name: p.name, email: p.email };
}

/**
 * Whether a user can be (or still is) a clinic's default provider: active,
 * and a provider at that clinic (pass their memberships there, if any).
 */
export function isUsableDefault(
  user: {
    role: string;
    isActive: boolean;
    clinicId: string | null;
    clinicMemberships?: { clinicId: string; role: string }[];
  },
  clinicId: string,
): boolean {
  return user.isActive && roleAtClinic(user, clinicId) === "PROVIDER";
}

/**
 * Assign one patient to their clinic's default provider. Call it wherever a
 * patient gains a clinic: created in the clinic, created by a payment link or
 * webhook, or moved between clinics. Never throws — a missed assignment must
 * not fail a checkout — and `assignDefaultProviderToAll` repairs any it missed.
 */
export async function assignDefaultProvider(
  customerId: string,
  clinicId: string | null | undefined,
): Promise<boolean> {
  if (!clinicId) return false;
  try {
    const provider = await activeDefaultProvider(clinicId);
    if (!provider) return false;
    await prisma.customerProviderAssignment.upsert({
      where: { providerId_customerId: { providerId: provider.id, customerId } },
      create: { providerId: provider.id, customerId, clinicId, assignedById: null },
      update: {},
    });
    return true;
  } catch (err) {
    console.error("[default-provider] assign failed", customerId, err);
    return false;
  }
}

/** Patients at the clinic not yet assigned to this provider. */
export function unassignedWhere(clinicId: string, providerId: string) {
  return {
    clinicId,
    providerAssignments: { none: { providerId } },
  };
}

/**
 * Assign every patient at the clinic to the provider, skipping those who
 * already are. Inactive patients are included, so a provider can open a past
 * patient's history too. Returns how many were added.
 */
export async function assignDefaultProviderToAll(
  clinicId: string,
  providerId: string,
  assignedById: string,
): Promise<number> {
  const missing = await prisma.customer.findMany({
    where: unassignedWhere(clinicId, providerId),
    select: { id: true },
  });
  if (missing.length === 0) return 0;
  const { count } = await prisma.customerProviderAssignment.createMany({
    data: missing.map((c) => ({ providerId, customerId: c.id, clinicId, assignedById })),
    skipDuplicates: true,
  });
  return count;
}
