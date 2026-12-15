import { after, NextResponse } from "next/server";
import { z } from "zod";
import { markLead } from "@/lib/call-center/desk-server";
import { bookingsAfterChange, sendBooking } from "@/lib/schedule/bookings-server";
import { bad, clinicRoute, readJson } from "@/lib/call-center/route-helpers";
import { MARKS, STAGES } from "@/lib/call-center/stages";
import { textsAfterMark } from "@/lib/texting/appointments";
import { feeAfterDesk } from "@/lib/flows/noshow";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mark"), mark: z.enum(MARKS) }),
  z.object({ action: z.literal("stage"), stage: z.enum(STAGES) }),
  z.object({ action: z.literal("priority"), priority: z.boolean() }),
  z.object({ action: z.literal("appt"), apptLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/) }),
]);

/** "Update without a call": showed / clinic cancelled / no-show, status, priority, appointment time. */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string; leadId: string }> }) {
  const r = await clinicRoute(ctx.params, ["leadId"] as const);
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  const res = await markLead({ clinicId: r.clinicId, userId: r.session.user.id, leadId: r.params.leadId, now: new Date(), ...parsed.data });
  if (!res.ok) return bad(res.error, res.status);
  // A cancel or a new time texts the patient; never fails the request.
  await textsAfterMark({
    clinicId: r.clinicId,
    leadId: r.params.leadId,
    userId: r.session.user.id,
    action: parsed.data.action,
    mark: parsed.data.action === "mark" ? parsed.data.mark : null,
    apptBefore: res.apptBefore,
    apptAfter: res.apptAfter,
  });
  // A moved or cancelled consult: keep the clinic's CRM booking in step. A
  // no-show or a cancel the clinic reported is already in its CRM.
  const send = await bookingsAfterChange({
    clinicId: r.clinicId,
    leadId: r.params.leadId,
    userId: r.session.user.id,
    userRole: r.session.user.originalRole ?? null,
    apptBefore: res.apptBefore,
    apptAfter: res.apptAfter,
    crmCancel: parsed.data.action !== "mark",
  });
  if (send) after(() => sendBooking(send).then(() => undefined, () => undefined));
  // The patient's no-show: a fee waiting for a super admin's approval
  // (src/lib/flows/noshow.ts). "Clinic: cancelled" never makes one. Never
  // fails the request.
  const fee =
    parsed.data.action === "mark" && parsed.data.mark === "noshow"
      ? await feeAfterDesk({
          clinicId: r.clinicId,
          leadId: r.params.leadId,
          userId: r.session.user.id,
          action: "noshow",
          apptBefore: res.apptBefore,
          now: new Date(),
        })
      : null;
  return NextResponse.json({ data: { message: [res.message, fee?.message].filter(Boolean).join(" ") } });
}
