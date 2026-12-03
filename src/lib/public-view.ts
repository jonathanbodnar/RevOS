import { headers } from "next/headers";
import { logAudit } from "./audit";

/**
 * Records one view of a public page (privacy, terms, text reminders). Call it
 * from the page's server component, which runs once per request. Keeps only
 * the referring site's host, never the full referring URL.
 */
export async function logPublicView(
  action: string,
  target?: { targetType: string; targetId: string; metadata?: Record<string, unknown> },
) {
  const h = await headers();
  if (h.get("next-router-prefetch") || h.get("purpose") === "prefetch") return;
  let referrer: string | null = null;
  try {
    const r = h.get("referer");
    referrer = r ? new URL(r).host : null;
  } catch {
    referrer = null;
  }
  await logAudit({
    actorRole: "PUBLIC",
    action,
    targetType: target?.targetType ?? null,
    targetId: target?.targetId ?? null,
    metadata: { ...target?.metadata, referrer },
  });
}
