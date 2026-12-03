import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { TelnyxError } from "@/lib/call-center/telnyx";
import { connectTexting } from "@/lib/texting/admin";

export const dynamic = "force-dynamic";

/** Super admin: point the texting number's messaging profile at our webhook (creates one if needed). */
export async function POST(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || new URL(req.url).origin;
  try {
    const r = await connectTexting(appUrl);
    await logAudit({
      actorId: g.session.user.id,
      actorRole: g.session.user.originalRole,
      action: "sms_settings.telnyx_connect",
      targetType: "CallCenterSettings",
      targetId: "default",
      metadata: { ok: true, created: r.created, profileId: r.profileId, webhookUrl: r.webhookUrl },
    });
    return NextResponse.json({ data: r });
  } catch (e) {
    const message = e instanceof TelnyxError ? e.message : "Couldn't connect texting in Telnyx.";
    await logAudit({
      actorId: g.session.user.id,
      actorRole: g.session.user.originalRole,
      action: "sms_settings.telnyx_connect",
      targetType: "CallCenterSettings",
      targetId: "default",
      metadata: { ok: false, status: e instanceof TelnyxError ? e.status : 500, code: e instanceof TelnyxError ? e.code ?? null : null },
    });
    if (e instanceof TelnyxError) return NextResponse.json({ error: message }, { status: e.status >= 500 ? 502 : e.status });
    throw e;
  }
}
