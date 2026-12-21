import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { saveCell } from "@/lib/payouts/sheet-server";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  columnId: z.string().min(1).max(40),
  rowKey: z.string().min(1).max(200),
  clinicId: z.string().min(1).max(40),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  customerId: z.string().min(1).max(40).nullable(),
  value: z.string().max(500).nullable(),
});

/** Set or clear one value on the payouts sheet. */
export async function PUT(req: Request) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    const value = await saveCell(parsed.data, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ data: { value } });
  } catch (e) {
    return payoutErrorResponse(e, "save that");
  }
}
