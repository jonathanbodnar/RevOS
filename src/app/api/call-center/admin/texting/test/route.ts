import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { usMobile } from "@/lib/phone";
import { sendTestText } from "@/lib/texting/admin";
import { SKIP_LABEL, type SkipReason } from "@/lib/texting/schedule";

export const dynamic = "force-dynamic";

const Body = z.object({ phone: z.string().max(40) });

/** Super admin: send the test text to a number they type (theirs). */
export async function POST(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await readJson(req));
  const phone = parsed.success ? usMobile(parsed.data.phone) : null;
  if (!phone) return bad("Enter a 10-digit US mobile number.");
  const r = await sendTestText(phone, g.session.user.id);
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    action: "sms.test_sent",
    targetType: "SmsMessage",
    targetId: r.id,
    metadata: { status: r.status, skipReason: r.skipReason ?? null },
  });
  const why = r.skipReason ? SKIP_LABEL[r.skipReason as SkipReason] ?? r.skipReason : null;
  const message =
    r.status === "sent"
      ? "Sent. It should arrive in a few seconds."
      : r.status === "failed"
        ? `Telnyx refused it: ${r.error ?? "unknown error"}`
        : `Not sent: ${why ?? "held"}.`;
  return NextResponse.json({ data: { status: r.status, message } });
}
