import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireStringParams } from "@/lib/route-params";
import { payments, PaymentError } from "@/lib/payments";

// The client token is single-use: mint a fresh one on every page load.
export const dynamic = "force-dynamic";

/**
 * Mint a Fortis clientToken for the public payment-link page.
 *
 * Always a tokenization intention: Fortis saves the card with NO charge, and
 * the submit route charges what's due on the server, so the amount is always
 * the link's and never the browser's. (A "sale" intention would charge inside
 * the iframe and leave us trusting a transaction id the browser sends back.)
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ token: string }> },
) {
  const params = await requireStringParams(ctx.params, ["token"] as const);
  if (!params.ok) return params.response;
  const { token } = params.value;

  const sess = await prisma.checkoutSession.findUnique({ where: { token } });
  const meta = sess?.metadataJson ? (safeJson(sess.metadataJson) as Record<string, unknown>) : {};
  const expired = typeof meta.expiresAt === "string" && new Date(meta.expiresAt).getTime() < Date.now();
  if (
    !sess ||
    !["payment", "subscription", "combined", "installments", "master"].includes(sess.mode) ||
    sess.status !== "open" ||
    expired
  ) {
    return NextResponse.json(
      { error: "Link expired or invalid" },
      { status: 404 },
    );
  }

  try {
    const clientToken = await payments.cardFormToken();
    return NextResponse.json({ clientToken, intentionType: "tokenization", isTrial: !!meta.trial });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Could not start the card form.";
    console.error(`[intention/payment-link] token=${token} mode=${sess.mode}: Fortis refused the card form`, msg);
    return NextResponse.json({ error: msg }, { status });
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
