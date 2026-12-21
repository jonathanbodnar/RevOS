import { NextResponse } from "next/server";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { sheetData } from "@/lib/payouts/sheet-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The payouts sheet for a clinic and month (src/lib/payouts/sheet-server.ts). Super admins and billing. */
export async function GET(req: Request) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const url = new URL(req.url);
  const clinicId = url.searchParams.get("clinicId") ?? "";
  const month = url.searchParams.get("month") ?? "";
  if (!/^[a-z0-9]{20,40}$/i.test(clinicId)) return NextResponse.json({ error: "Pick a clinic." }, { status: 400 });
  try {
    return NextResponse.json({ data: await sheetData(clinicId, month) });
  } catch (e) {
    return payoutErrorResponse(e, "load the sheet");
  }
}
