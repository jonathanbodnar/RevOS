import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { usMobile } from "@/lib/phone";
import { SaveCardClient } from "./client";
import { hasLaterCharges, planKind, recurringAuthText } from "@/lib/recurring-auth";
import { cardUpdateCharges } from "@/lib/recurring-auth-server";
import { linkPlanIds } from "@/lib/flows/send";

/** The plan the link was sent for (a declined installment), if any. */
function linkPlanIdsOf(metadataJson: string | null): string[] {
  try {
    return linkPlanIds(JSON.parse(metadataJson ?? "{}"));
  } catch {
    return [];
  }
}

export const dynamic = "force-dynamic";

export default async function SaveCardPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const session = await prisma.checkoutSession.findUnique({
    where: { token },
    include: { customer: true, clinic: true },
  });
  if (!session || session.mode !== "save_card" || !session.customer) {
    notFound();
  }
  // One view per open (link previews and prefetches skipped); which flow sent the link, if any.
  const h = await headers();
  if (!h.get("next-router-prefetch") && h.get("purpose") !== "prefetch") {
    let flow: string | null = null;
    try {
      flow = (JSON.parse(session.metadataJson ?? "{}") as { flow?: string }).flow ?? null;
    } catch {
      flow = null;
    }
    await logAudit({
      actorRole: "PUBLIC",
      clinicId: session.clinicId,
      action: "ui.save_card.view",
      targetType: "CheckoutSession",
      targetId: session.id,
      metadata: { status: session.status, flow },
    });
  }
  const mobile = session.customer.phone ? usMobile(session.customer.phone) : null;
  // The recurring-billing box for the plan this card will pay (the route
  // rebuilds the same wording and refuses the card without it).
  const plan = session.status === "completed" ? null : await cardUpdateCharges(session.customer.id, linkPlanIdsOf(session.metadataJson));
  const recurringAuth =
    plan && hasLaterCharges(plan.terms)
      ? { text: recurringAuthText(plan.terms, { clinicName: session.clinic?.name ?? null, context: "card_update" }), plan: planKind(plan.terms) }
      : null;

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-slate-50">
      <div className="w-full max-w-md">
        <div className="text-center mb-6">
          <div className="inline-flex h-12 w-12 items-center justify-center rounded-xl bg-brand-600 text-white font-bold text-lg mb-3 overflow-hidden">
            {session.clinic?.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={session.clinic.logoUrl}
                alt={session.clinic.name ?? "RevOS"}
                className="h-full w-full object-contain"
              />
            ) : (
              (session.clinic?.name ?? "R").charAt(0).toUpperCase()
            )}
          </div>
          <h1 className="text-xl font-semibold text-slate-900">
            {session.clinic?.name ?? "RevOS"}
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Please update your payment information
          </p>
        </div>
        <div className="card-pad">
          {session.status === "completed" ? (
            <div className="text-center py-6">
              <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 mb-3">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <p className="text-sm font-medium text-slate-900">Card saved successfully</p>
              <p className="text-xs text-slate-500 mt-1">You can close this window.</p>
            </div>
          ) : (
            <SaveCardClient token={token} sessionId={session.id} phoneLast4={mobile ? mobile.slice(-4) : null} recurringAuth={recurringAuth} />
          )}
          <div className="flex items-center justify-center gap-1.5 mt-4 text-[11px] text-slate-400">
            <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
            <span>Secured by Fortis • SSL Encryption</span>
          </div>
        </div>
      </div>
    </div>
  );
}
