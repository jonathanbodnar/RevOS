import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { readJsonBody } from "@/lib/call-center/import-server";
import { clinicRoute } from "@/lib/call-center/route-helpers";
import {
  createSheetSyncKey,
  revokeSheetSyncKey,
  setSheetSyncStyle,
  sheetSyncView,
} from "@/lib/call-center/sheet-sync-server";
import { SHEET_STYLES } from "@/lib/call-center/status-text";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clinicId: string }> };

const CreateBody = z.strictObject({ style: z.enum(SHEET_STYLES).optional() });
const StyleBody = z.strictObject({ style: z.enum(SHEET_STYLES) });

const noStore = { headers: { "Cache-Control": "no-store" } };

/** The clinic's sheet sync (never the key). */
export async function GET(_req: Request, ctx: Ctx) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  return NextResponse.json({ sync: await sheetSyncView(r.clinicId) }, noStore);
}

/** Make a sync key. It's in this response only; the old key stops working. */
export async function POST(req: Request, ctx: Ctx) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  const raw = await readJsonBody(req, 4 * 1024);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });
  const parsed = CreateBody.safeParse(raw.value);
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const { key, view, replaced } = await createSheetSyncKey({
    clinicId: r.clinicId,
    createdById: r.session.user.id,
    style: parsed.data.style,
  });
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    clinicId: r.clinicId,
    action: "sheet_sync.key_created",
    targetType: "ClinicSheetSync",
    targetId: view.id,
    metadata: { replaced, style: view.style, hint: view.tokenHint },
  });
  return NextResponse.json({ key, sync: view }, noStore);
}

/** Change which status words the sheet uses. */
export async function PATCH(req: Request, ctx: Ctx) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  const raw = await readJsonBody(req, 4 * 1024);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });
  const parsed = StyleBody.safeParse(raw.value);
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  if (!(await setSheetSyncStyle(r.clinicId, parsed.data.style))) {
    return NextResponse.json({ error: "Make a sync key first." }, { status: 404 });
  }
  const view = await sheetSyncView(r.clinicId);
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    clinicId: r.clinicId,
    action: "sheet_sync.style_set",
    targetType: "ClinicSheetSync",
    targetId: view?.id ?? null,
    metadata: { style: parsed.data.style },
  });
  return NextResponse.json({ sync: view }, noStore);
}

/** Turn the key off right away. The sheet's next sync gets a 401. */
export async function DELETE(_req: Request, ctx: Ctx) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (!(await revokeSheetSyncKey(r.clinicId))) {
    return NextResponse.json({ error: "There's no key to turn off." }, { status: 404 });
  }
  const view = await sheetSyncView(r.clinicId);
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    clinicId: r.clinicId,
    action: "sheet_sync.key_revoked",
    targetType: "ClinicSheetSync",
    targetId: view?.id ?? null,
  });
  return NextResponse.json({ sync: view }, noStore);
}
