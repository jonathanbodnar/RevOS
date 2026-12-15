import { NextResponse } from "next/server";
import { authenticateClinicApi, pageParams } from "@/lib/clinic-api/keys";
import { dayRange, lineJson, pageOf } from "@/lib/clinic-api/shape";
import { clinicLines } from "@/lib/payouts/ledger";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/clinic/payments?from&to&limit&cursor
 * Every line that makes up the clinic's earnings for the days given, oldest
 * first: sales, renewals, money the clinic collected itself and the
 * Automations tier fee, each with its split, implementor fee and net.
 */
export async function GET(req: Request) {
  const caller = await authenticateClinicApi(req, "payments");
  if ("error" in caller) return caller.error;
  const url = new URL(req.url);
  const range = dayRange(url.searchParams.get("from"), url.searchParams.get("to"));
  if (!range) return NextResponse.json({ error: "from and to must be YYYY-MM-DD dates, from on or before to." }, { status: 400 });
  const { limit, cursor } = pageParams(url);
  const { lines } = await clinicLines(caller.clinicId, range.window);
  const page = pageOf(lines.map(lineJson), limit, cursor);
  return NextResponse.json({ ...page, from: range.first, to: range.last });
}
