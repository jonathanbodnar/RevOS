import { headers } from "next/headers";
import { logAudit } from "./audit";

/**
 * Records one view of a signed-in page (`ui.*` in the AuditLog, hidden from
 * /admin/audit). Call it from the page's server component, which runs once per
 * request; link prefetches are skipped so they don't count as views.
 */
export async function logPageView(
  session: { user: { id: string; originalRole: string } },
  action: string,
  target: { targetType: string; targetId: string | null; clinicId?: string | null } | null = null,
  metadata: Record<string, unknown> = {},
) {
  const h = await headers();
  if (h.get("next-router-prefetch") || h.get("purpose") === "prefetch") return;
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: target?.clinicId ?? null,
    action,
    targetType: target?.targetType ?? null,
    targetId: target?.targetId ?? null,
    metadata,
  });
}
