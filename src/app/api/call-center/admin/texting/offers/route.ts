import { after, NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { kickQueue, offerRecipients, queueOffers } from "@/lib/texting/admin";

export const dynamic = "force-dynamic";

const Body = z.object({
  body: z.string().min(1).max(400),
  /** The person typed SEND. */
  confirm: z.literal("SEND"),
});

export async function GET() {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  return NextResponse.json({ data: { recipients: (await offerRecipients()).length } });
}

/** Super admin: queue one offer per person with web offers consent (sent inside the offers window and caps). */
export async function POST(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad('Type SEND to confirm.');
  const r = await queueOffers(parsed.data.body, g.session.user.id);
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    action: r.ok ? "sms.offer_queued" : "sms.offer_refused",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: r.ok ? { count: r.queued, length: parsed.data.body.trim().length } : { error: r.error },
  });
  if (!r.ok) return bad(r.error, 409);
  // Send what may go now after the response; the cron sends the rest.
  after(kickQueue);
  return NextResponse.json({ data: { queued: r.queued } });
}
