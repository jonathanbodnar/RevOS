import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { saveAllClinicsTemplate } from "@/lib/flows/config";
import { TEMPLATE_KEYS } from "@/lib/flows/templates";

export const dynamic = "force-dynamic";

const Body = z.object({ key: z.enum(TEMPLATE_KEYS), body: z.string().max(600).nullable() });

/**
 * Admin → Flows → Texts for every clinic: the wording a clinic without its own
 * sends (checked before it saves). null puts the built-in default back.
 * Super admins only.
 */
export async function PUT(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const res = await saveAllClinicsTemplate({ ...parsed.data, userId: guard.session.user.id, role: guard.session.user.originalRole ?? null });
  if (!res.ok) return NextResponse.json({ error: res.problems.join(" "), problems: res.problems }, { status: 400 });
  return NextResponse.json({ data: { templates: res.templates, custom: Object.keys(res.custom) } });
}
