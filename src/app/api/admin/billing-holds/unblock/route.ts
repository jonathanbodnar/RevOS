import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi } from "@/lib/payouts/guard";
import { HoldError, unblockCard } from "@/lib/disputes/billing-hold";

export const dynamic = "force-dynamic";

const Body = z.strictObject({ paymentMethodId: z.string().min(1).max(64) });

/** Unblock a card blocked for a dispute (super admins only): RevOS may charge it again. */
export async function POST(req: Request) {
  const g = await requireMoneyAdminApi({ superAdminOnly: true });
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    await unblockCard(parsed.data.paymentMethodId, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof HoldError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[disputes] unblock failed", e);
    return NextResponse.json({ error: "Couldn't unblock it. Nothing was changed; try again." }, { status: 500 });
  }
}
