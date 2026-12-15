import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { CancelledRowSchema, MAX_IMPORT_ROWS, importCancelledRows } from "@/lib/churn/cancelled-import";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const Body = z.strictObject({
  clinicId: z.string().min(1).max(64),
  fileName: z.string().max(200).nullable().optional(),
  /** false: preview only, nothing saved. */
  commit: z.boolean(),
  rows: z.array(CancelledRowSchema).min(1).max(MAX_IMPORT_ROWS),
});

/** Preview or import a revenue workbook's Cancelled tab for one clinic (rows normalized in the browser). */
export async function POST(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const d = parsed.data;
  const clinic = await prisma.clinic.findUnique({ where: { id: d.clinicId }, select: { id: true } });
  if (!clinic) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  const { session } = guard;
  const result = await importCancelledRows({
    clinicId: clinic.id,
    fileName: d.fileName ?? null,
    rows: d.rows,
    commit: d.commit,
    actor: { id: session.user.id, role: session.user.originalRole },
    now: new Date(),
  });
  return NextResponse.json(result);
}
