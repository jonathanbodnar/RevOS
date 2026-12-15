import { NextResponse } from "next/server";
import { authenticateClinicApi } from "@/lib/clinic-api/keys";
import { dayRange, earningsJson } from "@/lib/clinic-api/shape";
import { clinicLedger } from "@/lib/payouts/ledger";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/clinic/earnings?from=YYYY-MM-DD&to=YYYY-MM-DD
 * The clinic's money for the days given (Central, both inclusive; default
 * this month to date): what was collected, the split, implementor fees, the
 * Automations tier, payouts, invoice payments and the balance.
 */
export async function GET(req: Request) {
  const caller = await authenticateClinicApi(req, "earnings");
  if ("error" in caller) return caller.error;
  const url = new URL(req.url);
  const range = dayRange(url.searchParams.get("from"), url.searchParams.get("to"));
  if (!range) return NextResponse.json({ error: "from and to must be YYYY-MM-DD dates, from on or before to." }, { status: 400 });
  const ledger = await clinicLedger(caller.clinicId, range.window);
  return NextResponse.json({ data: earningsJson(range, ledger.lines, ledger.balance) });
}
