import { prisma } from "@/lib/prisma";
import { requireClinicAdminContext } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { ApiKeysClient } from "./api-keys-client";

export const dynamic = "force-dynamic";

const ENDPOINTS = [
  {
    path: "GET /api/v1/clinic/earnings?from=2026-12-01&to=2026-12-31",
    what: "Totals for the days given (Central time, both days included; default: this month so far): collected, your share, RevOS's share, implementor fees, the Automations tier, payouts, invoice payments and the balance.",
  },
  {
    path: "GET /api/v1/clinic/payments?from=…&to=…&limit=50&cursor=…",
    what: "Every line behind those totals, oldest first: sales, renewals, refunds, money you collected yourself, commissions, the Automations fee, adjustments (`kind` and `method` `adjustment`: a credit or charge RevOS added, + to you or − from you) and chargebacks (`kind` `chargeback`: your share of a payment the bank took back, − from you, and + back if the bank reverses it), each with its split, implementor fee and net to you. `date` is the day it counts on (a payment that came in late counts on the payout that paid it); `paidOn` is the payment's own day. Days RevOS already paid out never change.",
  },
  { path: "GET /api/v1/clinic/subscriptions?status=active", what: "Your patients' plans: status, amount, how often, the next charge date and how each one ended." },
  { path: "GET /api/v1/clinic/payouts", what: "What RevOS paid you, newest first, with the payout period." },
  { path: "GET /api/v1/clinic/invoices?status=open", what: "What you owe RevOS for money you collected yourself: amount, paid, remaining." },
];

/** The clinic's read-only API: keys and how to use them. Clinic admins only. */
export default async function ClinicApiPage() {
  const { session, clinicId } = await requireClinicAdminContext();
  const keys = await prisma.clinicApiKey.findMany({
    where: { clinicId },
    orderBy: [{ revokedAt: "asc" }, { createdAt: "desc" }],
    select: { id: true, name: true, prefix: true, createdAt: true, lastUsedAt: true, revokedAt: true },
  });
  await logPageView(session, "ui.clinic_api.view", { targetType: "Clinic", targetId: clinicId, clinicId }, { keys: keys.filter((k) => !k.revokedAt).length });

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">API</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Read your clinic&apos;s money from your own tools. Keys only read: they can&apos;t charge, refund or change anything, and
          they never see card details. Patients appear as an id and a name only.
        </p>
      </div>

      <ApiKeysClient
        keys={keys.map((k) => ({
          id: k.id,
          name: k.name,
          prefix: k.prefix,
          createdAt: k.createdAt.toISOString(),
          lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
          revokedAt: k.revokedAt?.toISOString() ?? null,
        }))}
      />

      <div className="card-pad space-y-4">
        <h3 className="text-sm font-semibold text-slate-900">How to call it</h3>
        <p className="text-sm text-slate-600">
          Send the key in the <code className="text-xs">Authorization</code> header. Every answer is JSON. Lists come in pages of{" "}
          <code className="text-xs">limit</code> (up to 200, default 50); pass <code className="text-xs">nextCursor</code> back as{" "}
          <code className="text-xs">cursor</code> for the next page. Money is in cents. Each key can make 60 requests a minute, and
          every request is logged.
        </p>
        <pre className="text-xs bg-slate-50 border border-line rounded-lg p-3 overflow-x-auto">
          {`curl https://revosportal.com/api/v1/clinic/earnings?from=2026-12-01 \\
  -H "Authorization: Bearer revos_live_…"`}
        </pre>
        <ul className="space-y-3">
          {ENDPOINTS.map((e) => (
            <li key={e.path}>
              <code className="text-xs text-slate-900">{e.path}</code>
              <p className="text-sm text-slate-600 mt-0.5">{e.what}</p>
            </li>
          ))}
        </ul>
        <p className="text-xs text-slate-500">
          Errors: 400 bad dates or cursor, 401 missing or revoked key, 429 too many requests.
        </p>
      </div>
    </div>
  );
}
