import { NextResponse } from "next/server";
import { getSession } from "../session";
import { PayoutError } from "./errors";

/**
 * Payouts, invoices and payroll: super admins and the billing department
 * (the same people who record payouts on the reports page). Some steps
 * (reopening a settled run) pass `superAdminOnly`.
 */
export async function requireMoneyAdminApi(opts: { superAdminOnly?: boolean } = {}) {
  const session = await getSession();
  if (!session?.user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const role = session.user.originalRole;
  const ok = role === "SUPER_ADMIN" || (!opts.superAdminOnly && role === "BILLING_DEPT");
  if (!ok) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { session };
}

/** A PayoutError as its response; anything else is logged and a 500. */
export function payoutErrorResponse(e: unknown, what: string): NextResponse {
  if (e instanceof PayoutError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error(`[payouts] ${what} failed`, e);
  return NextResponse.json({ error: `Couldn't ${what}. Nothing was changed; try again.` }, { status: 500 });
}
