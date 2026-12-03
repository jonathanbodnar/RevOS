import { headers } from "next/headers";
import { logAudit } from "../audit";

/**
 * Records one view of a call center page (`ui.*` in the AuditLog, hidden from
 * /admin/audit). Call it from the page's server component, which runs once per
 * request; link prefetches are skipped so they don't count as views.
 */
export async function logCallCenterView(
  session: { user: { id: string; originalRole: string } },
  action: string,
  clinicId: string | null,
  metadata: Record<string, unknown> = {},
) {
  const h = await headers();
  if (h.get("next-router-prefetch") || h.get("purpose") === "prefetch") return;
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action,
    targetType: clinicId ? "Clinic" : "CallCenter",
    targetId: clinicId,
    metadata,
  });
}
