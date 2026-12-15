import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { payoutErrorResponse } from "@/lib/payouts/guard";
import { MAX_SHEET_COLS, MAX_SHEET_ROWS } from "@/lib/payouts/workbook";
import { applyImport, planImport } from "@/lib/payouts/workbook-server";

export const dynamic = "force-dynamic";

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const tooBig = () => NextResponse.json({ error: "This workbook is too big to import at once (8 MB). Remove other tabs or old rows and try again." }, { status: 413 });

const cell = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);
const Body = z.object({
  clinicId: z.string().min(1).max(40),
  fileName: z.string().max(200).optional(),
  /** The workbook's tabs as read in the browser (dates as ISO strings). */
  sheets: z
    .array(z.object({ name: z.string().max(100), rows: z.array(z.array(cell).max(MAX_SHEET_COLS)).max(MAX_SHEET_ROWS) }))
    .min(1)
    .max(12),
  /** Record the Payout tab's past checks as payouts. */
  pastChecks: z.boolean().default(false),
  /** false = preview only. */
  apply: z.boolean().default(false),
});

/**
 * Import a clinic's program revenue workbook: preview (what would be created,
 * merged, skipped or doesn't line up), then apply. Super admins only: it can
 * credit implementors to patients.
 */
export async function POST(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  // The three tabs of one workbook are well under this; refuse anything bigger before reading it.
  if (Number(req.headers.get("content-length") ?? 0) > MAX_IMPORT_BYTES) return tooBig();
  const text = await req.text().catch(() => "");
  if (text.length > MAX_IMPORT_BYTES) return tooBig();
  const parsed = Body.safeParse((() => { try { return JSON.parse(text); } catch { return null; } })());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const { clinicId, fileName, sheets, pastChecks, apply } = parsed.data;
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { id: true } });
  if (!clinic) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  try {
    if (!apply) {
      const { plan } = await planImport(clinicId, sheets, { pastChecks });
      await logAudit({
        actorId: session.user.id,
        actorRole: session.user.originalRole,
        clinicId,
        action: "payment_import.preview",
        targetType: "Clinic",
        targetId: clinicId,
        metadata: { ...plan.summary },
      });
      return NextResponse.json({ data: { summary: plan.summary, report: plan.report, paidThrough: plan.paidThrough } });
    }
    const r = await applyImport({ clinicId, sheets, fileName: fileName ?? null, pastChecks, actorId: session.user.id });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "payment_import.apply",
      targetType: "PaymentImport",
      targetId: r.batchId,
      metadata: { ...r.summary, pastChecks },
    });
    return NextResponse.json({ data: r }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, apply ? "import the workbook" : "read the workbook");
  }
}
