import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi } from "@/lib/payouts/guard";
import { DISPUTE_NOTE_MAX, DisputeError, markDisputeHandled } from "@/lib/disputes/handle";

export const dynamic = "force-dynamic";

const Body = z.strictObject({ note: z.string().max(DISPUTE_NOTE_MAX) });

/** Admin → Disputes "Mark handled" (super admins and billing). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    await markDisputeHandled(id, parsed.data.note, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof DisputeError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[disputes] mark handled failed", e);
    return NextResponse.json({ error: "Couldn't save that. Nothing was changed; try again." }, { status: 500 });
  }
}
