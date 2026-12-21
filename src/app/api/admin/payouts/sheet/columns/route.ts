import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { createColumn } from "@/lib/payouts/sheet-server";
import { COLUMN_TYPES, EFFECTS } from "@/lib/payouts/sheet";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  label: z.string().min(1).max(60),
  type: z.enum(COLUMN_TYPES),
  options: z.array(z.string().max(40)).max(30).optional(),
  effect: z.enum(EFFECTS).optional(),
  inReports: z.boolean().optional(),
});

/** Add a column to the payouts sheet. */
export async function POST(req: Request) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    return NextResponse.json({ data: await createColumn(parsed.data, { id: g.session.user.id, role: g.session.user.originalRole }) }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, "add the column");
  }
}
