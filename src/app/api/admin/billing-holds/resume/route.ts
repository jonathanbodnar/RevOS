import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi } from "@/lib/payouts/guard";
import { HoldError, resumePlan } from "@/lib/disputes/billing-hold";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  kind: z.enum(["subscription", "schedule"]),
  id: z.string().min(1).max(64),
  nextDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paymentMethodId: z.string().min(1).max(64).nullish(),
});

/** Resume a plan held for a card dispute (super admins and billing): docs/disputes.md. */
export async function POST(req: Request) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    await resumePlan(parsed.data, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof HoldError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[disputes] resume failed", e);
    return NextResponse.json({ error: "Couldn't resume it. Nothing was changed; try again." }, { status: 500 });
  }
}
