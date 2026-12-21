import { after, NextResponse } from "next/server";
import { z } from "zod";
import { afterOutcome } from "@/lib/call-center/dialer";
import { bookingsAfterChange, sendBooking } from "@/lib/schedule/bookings-server";
import { logOutcome } from "@/lib/call-center/desk-server";
import { bad, clinicRoute, readJson } from "@/lib/call-center/route-helpers";
import { CALL_OUTCOMES, QUEUE_KINDS, TOUCHES } from "@/lib/call-center/stages";
import { textsAfterOutcome } from "@/lib/texting/appointments";
import { feeAfterDesk } from "@/lib/flows/noshow";

export const dynamic = "force-dynamic";

const Body = z.object({
  kind: z.enum([...QUEUE_KINDS, "manual", "inbound"]),
  touch: z.enum(TOUCHES).optional().nullable(),
  outcome: z.enum(CALL_OUTCOMES),
  scheduledLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional().nullable(),
  note: z.string().max(2000).optional().nullable(),
  /** Not qualified: NQ_REASONS. Not interested, cancelled: the Texting page's lists. Call back: CALLBACK_REASONS. Null: skipped. */
  reason: z.string().max(60).optional().nullable(),
  redial: z.boolean().optional(),
  callId: z.string().max(40).optional().nullable(),
  /** The agent read the texting script and they said yes (appointment texts). */
  textsOk: z.boolean().optional(),
});

/** Log the result of a call (the outcome buttons on the desk). */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string; leadId: string }> }) {
  const r = await clinicRoute(ctx.params, ["leadId"] as const);
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  const { textsOk, ...input } = parsed.data;
  const res = await logOutcome({
    clinicId: r.clinicId,
    userId: r.session.user.id,
    leadId: r.params.leadId,
    ...input,
    now: new Date(),
  });
  if (!res.ok) return bad(res.error, res.status);
  // Free the phone line for the next call (and keep going in auto mode).
  if (parsed.data.outcome !== "note") await afterOutcome(r.session.user.id, parsed.data.callId ?? null);
  // Texts (consent, booked/moved/cancelled/missed); never fails the request.
  const texts = await textsAfterOutcome({
    clinicId: r.clinicId,
    leadId: r.params.leadId,
    userId: r.session.user.id,
    userRole: r.session.user.originalRole ?? null,
    outcome: input.outcome,
    touch: input.touch ?? null,
    textsOk,
    apptBefore: res.apptBefore,
    apptAfter: res.apptAfter,
    reason: res.reason ?? null,
    redialNext: res.redialNext,
  });
  // A new, moved or cancelled consult: record it for the clinic's CRM and send
  // it after responding, so the desk never waits on the CRM.
  const send = await bookingsAfterChange({
    clinicId: r.clinicId,
    leadId: r.params.leadId,
    userId: r.session.user.id,
    userRole: r.session.user.originalRole ?? null,
    apptBefore: res.apptBefore,
    apptAfter: res.apptAfter,
  });
  if (send) after(() => sendBooking(send).then(() => undefined, () => undefined));
  // They cancelled inside the late-cancel window: a fee waiting for a super
  // admin's approval (src/lib/flows/noshow.ts). Never fails the request.
  const fee =
    input.outcome === "cancel"
      ? await feeAfterDesk({ clinicId: r.clinicId, leadId: r.params.leadId, userId: r.session.user.id, action: "cancel", apptBefore: res.apptBefore, now: new Date() })
      : null;
  const message = [texts.replace ?? [res.message, texts.append].filter(Boolean).join(" "), fee?.message].filter(Boolean).join(" ");
  return NextResponse.json({ data: { message, advance: res.advance, redialNext: res.redialNext } });
}
