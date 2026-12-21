import { NextResponse } from "next/server";
import { z } from "zod";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { DESK_TEXT_KEYS, EDITABLE_REASON_OUTCOMES, MAX_REASON_LENGTH, MAX_REASONS, STATUS_TEXT_OUTCOMES } from "@/lib/texting/desk-texts";
import { saveDeskTexts } from "@/lib/texting/desk-texts-server";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  /** A desk text's wording; null or the default puts the default back. */
  z.object({ action: z.literal("template"), key: z.enum(DESK_TEXT_KEYS), body: z.string().max(1000).nullable() }),
  /** Whether a desk status sends its text. */
  z.object({ action: z.literal("status"), status: z.enum(STATUS_TEXT_OUTCOMES), on: z.boolean() }),
  /** The reasons the desk offers after Not interested or Cancelled; null puts the defaults back. */
  z.object({
    action: z.literal("reasons"),
    outcome: z.enum(EDITABLE_REASON_OUTCOMES),
    reasons: z.array(z.string().max(MAX_REASON_LENGTH * 2)).max(MAX_REASONS * 2).nullable(),
  }),
]);

/** Super admin: the desk's texts for every clinic (Texting page → Status texts). */
export async function PUT(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  const res = await saveDeskTexts({ patch: parsed.data, userId: g.session.user.id, role: g.session.user.originalRole ?? null });
  if (!res.ok) return NextResponse.json({ error: res.error, problems: res.problems }, { status: 400 });
  return NextResponse.json({ data: res.settings });
}
