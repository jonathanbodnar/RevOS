import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { bad, clinicRoute, readJson } from "@/lib/call-center/route-helpers";
import { VERBAL_SCRIPT_VERSION } from "@/lib/sms-program";
import { deskConsent } from "@/lib/texting/appointments";
import { SKIP_LABEL, type SkipReason } from "@/lib/texting/schedule";

export const dynamic = "force-dynamic";

const Body = z.object({
  agreed: z.literal(true),
  /** The script version the desk showed; a stale page must reload first. */
  scriptVersion: z.string().max(20),
});

/**
 * "They agreed to texts (read script)" from Update without a call: records the
 * spoken yes (appointment texts only) and sends the opt-in confirmation.
 */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string; leadId: string }> }) {
  const r = await clinicRoute(ctx.params, ["leadId"] as const);
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  if (parsed.data.scriptVersion !== VERBAL_SCRIPT_VERSION) return bad("The texting script changed. Reload the page and read the new one.", 409);
  const lead = await prisma.lead.findFirst({ where: { id: r.params.leadId, clinicId: r.clinicId }, select: { id: true } });
  if (!lead) return bad("Lead not found", 404);
  const res = await deskConsent({
    clinicId: r.clinicId,
    leadId: lead.id,
    staffId: r.session.user.id,
    staffRole: r.session.user.originalRole ?? null,
  });
  if (!res) return bad("Couldn't save the text consent. Try again.", 500);
  let message = "Texts on. They'll get a confirmation text now.";
  if (res.status === "queued") message = "Texts on. The confirmation text will go shortly.";
  else if (res.status !== "sent") {
    const why = res.skipReason ? SKIP_LABEL[res.skipReason as SkipReason] ?? res.skipReason : "it failed";
    message = `Texts on. No confirmation text went out (${why.toLowerCase()}).`;
  }
  return NextResponse.json({ data: { message } });
}
