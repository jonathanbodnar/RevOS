import { NextResponse } from "next/server";
import { bad, clinicRoute } from "@/lib/call-center/route-helpers";
import { readJsonBody } from "@/lib/call-center/import-server";
import { listSheetImports, runSheetImport, SheetImportBodySchema } from "@/lib/schedule/sheet-import-server";
import { SHEET_KINDS } from "@/lib/schedule/sheet-import";

export const dynamic = "force-dynamic";

/** Past Consults Booked, flash history and clinic notes imports for this clinic (super admins). */
export async function GET(_req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can import past records.", 403);
  return NextResponse.json({ data: await listSheetImports({ clinicId: r.clinicId, kinds: [...SHEET_KINDS] }) });
}

/**
 * Preview (`dryRun: true`) or run one import. Only normalized rows arrive;
 * the file stays in the browser. The response's match report has row numbers
 * and reason codes, never names or notes.
 */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can import past records.", 403);
  const body = await readJsonBody(req, 6 * 1024 * 1024);
  if (!body.ok) {
    return bad(body.status === 413 ? "This file is too big to import at once (over 6 MB). Split it into smaller files and import them one at a time." : body.error, body.status);
  }
  const parsed = SheetImportBodySchema.safeParse(body.value);
  if (!parsed.success) return bad("Invalid input");
  const result = await runSheetImport(r.clinicId, parsed.data, { id: r.session.user.id, role: r.session.user.originalRole });
  return NextResponse.json({ data: result });
}
