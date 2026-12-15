import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireClinicApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { customerScopeWhere } from "@/lib/roles";
import { pullClinicNotes } from "@/lib/schedule/clinic-notes-server";

export const dynamic = "force-dynamic";

/**
 * Pull this patient's visit notes from the clinic's CRM (Zenoti, Mindbody)
 * into the Notes tab. Anyone who can open the patient may (providers only on
 * their assigned patients). The notes are encrypted; the audit row records
 * only counts.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const p = await requireStringParams(ctx.params, ["id"] as const);
  if (!p.ok) return p.response;
  const customer = await prisma.customer.findFirst({
    where: { id: p.value.id, ...customerScopeWhere(session.user, clinicId) },
    select: { id: true },
  });
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  const res = await pullClinicNotes(clinicId, customer.id, { id: session.user.id, role: session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ data: { found: res.found, added: res.added, notes: res.notes } });
}
