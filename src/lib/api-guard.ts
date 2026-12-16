import { NextResponse } from "next/server";
import { getSession } from "./session";
import { canAdministerClinic, hasClinicWorkspace, isFrontDeskRole } from "./roles";

/**
 * Deny providers a billing action. Providers are scoped to charting/InBody/
 * cards for their assigned patients — never charges, holds, subscriptions, or
 * clinic-wide billing. Returns a 403 response to short-circuit, or null.
 */
export function denyProvider(session: {
  user: { originalRole: string };
}): NextResponse | null {
  if (session.user.originalRole === "PROVIDER") {
    return NextResponse.json(
      { error: "Providers can't perform billing actions." },
      { status: 403 },
    );
  }
  return null;
}

/** What the front desk is told on a clinic route that isn't theirs. */
export const FRONT_DESK_REFUSED = "The front desk can't do this. Ask a clinic admin.";

/**
 * Require an authenticated session with clinic context. Returns a tuple of
 * `[session, clinicId]` on success, or a NextResponse to short-circuit.
 * `clinicId` is the active clinic (or the impersonated one); the session's
 * `originalRole` is the role there.
 *
 * Only roles that work in a clinic get through (`hasClinicWorkspace`: clinic
 * admins, providers, the front desk, super admins in a clinic). The front desk
 * only where the route says so with `{ allowFrontDesk: true }`: adding a
 * card, one-time charges, holds, the save-card link. Every other clinic route
 * refuses them, including routes added later that don't opt in.
 */
export async function requireClinicApi(opts: { allowFrontDesk?: boolean } = {}) {
  const session = await getSession();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const clinicId = session.user.effectiveClinicId;
  if (!clinicId) {
    return {
      error: NextResponse.json(
        { error: "No clinic context on session" },
        { status: 400 },
      ),
    };
  }
  const role = session.user.originalRole;
  if (!hasClinicWorkspace(role)) {
    return {
      error: NextResponse.json(
        { error: "Your login doesn't work in a clinic." },
        { status: 403 },
      ),
    };
  }
  if (isFrontDeskRole(role) && !opts.allowFrontDesk) {
    return { error: NextResponse.json({ error: FRONT_DESK_REFUSED }, { status: 403 }) };
  }
  return { session, clinicId };
}

/**
 * Clinic context for clinic admins only — the route twin of
 * `requireClinicAdminContext`, for clinic-wide admin actions (team, settings,
 * clinic payment links, API keys, earnings). An allow-list: clinic admins and
 * super admins in a clinic; providers, the front desk and any other role get
 * 403. Uses the role at the ACTIVE clinic.
 */
export async function requireClinicAdminApi() {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard;
  if (!canAdministerClinic(guard.session.user.originalRole)) {
    return {
      error: NextResponse.json(
        { error: "Only clinic admins can do this." },
        { status: 403 },
      ),
    };
  }
  return guard;
}

/** Require a logged-in super admin (clinic impersonation not required). */
export async function requireSuperAdminApi() {
  const session = await getSession();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (session.user.originalRole !== "SUPER_ADMIN") {
    return {
      error: NextResponse.json(
        { error: "Only super admins can perform this action." },
        { status: 403 },
      ),
    };
  }
  return { session };
}

/**
 * Require super admin (or super admin impersonating) for sensitive operations
 * like refunds and removing payment methods.
 */
export async function requireSuperAdminClinicApi() {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard;
  const { session, clinicId } = guard;
  if (session.user.originalRole !== "SUPER_ADMIN") {
    return {
      error: NextResponse.json(
        { error: "Only super admins can perform this action." },
        { status: 403 },
      ),
    };
  }
  return { session, clinicId };
}
