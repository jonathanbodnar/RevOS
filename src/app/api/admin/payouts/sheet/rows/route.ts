import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { addRow } from "@/lib/payouts/sheet-server";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  clinicId: z.string().min(1).max(40),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().min(1).max(200),
  amountCents: z.number().int(),
});

/** Add a row (money owed to the clinic or by it) to the payouts sheet; the next run pays it. */
export async function POST(req: Request) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    const row = await addRow(parsed.data, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ data: { id: row.id } }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, "add the row");
  }
}
