import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireStringParams } from "@/lib/route-params";
import { payments, PaymentError } from "@/lib/payments";

export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ token: string }> },
) {
  const params = await requireStringParams(ctx.params, ["token"] as const);
  if (!params.ok) return params.response;
  const { token } = params.value;
  const sess = await prisma.checkoutSession.findUnique({ where: { token } });
  if (!sess || sess.mode !== "save_card" || sess.status !== "open") {
    return NextResponse.json({ error: "Link expired or invalid" }, { status: 404 });
  }
  try {
    const clientToken = await payments.cardFormToken();
    return NextResponse.json({ clientToken, intentionType: "tokenization" });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Could not start the card form.";
    console.error("[intention/save-card] Fortis refused the card form", msg);
    return NextResponse.json({ error: msg }, { status });
  }
}
