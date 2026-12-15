import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { canUseClinicFeed, requireSignedInApi, type AnySession } from "@/lib/schedule/access";
import { createFeed, currentFeed, revokeFeed, type FeedOwner } from "@/lib/schedule/feeds-server";

export const dynamic = "force-dynamic";

/**
 * Calendar links. `kind=user` is the signed-in person's own link; `kind=clinic`
 * a clinic's (super admins, agents for their clinics, clinic admins for their own).
 * GET shows the live link, POST makes a new one (turning off the old one),
 * DELETE turns it off.
 */
const Body = z.strictObject({
  kind: z.enum(["user", "clinic"]),
  clinicId: z.string().min(1).max(40).optional(),
});

async function ownerFor(session: AnySession, kind: "user" | "clinic", clinicId: string | null | undefined): Promise<FeedOwner | NextResponse> {
  if (kind === "user") return { kind: "user", userId: session.user.id };
  if (!clinicId) return NextResponse.json({ error: "Pick a clinic." }, { status: 400 });
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { id: true, isActive: true } });
  if (!clinic?.isActive || !(await canUseClinicFeed(session, clinicId))) {
    return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  }
  return { kind: "clinic", clinicId };
}

function origin(req: Request): string | null {
  try {
    return new URL(req.url).origin;
  } catch {
    return null;
  }
}

export async function GET(req: Request) {
  const r = await requireSignedInApi();
  if ("error" in r) return r.error;
  const url = new URL(req.url);
  const parsed = Body.safeParse({ kind: url.searchParams.get("kind") ?? "user", clinicId: url.searchParams.get("clinicId") ?? undefined });
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const owner = await ownerFor(r.session, parsed.data.kind, parsed.data.clinicId);
  if (owner instanceof NextResponse) return owner;
  return NextResponse.json({ data: await currentFeed(owner, origin(req)) });
}

export async function POST(req: Request) {
  const r = await requireSignedInApi();
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const owner = await ownerFor(r.session, parsed.data.kind, parsed.data.clinicId);
  if (owner instanceof NextResponse) return owner;
  const feed = await createFeed(owner, { id: r.session.user.id, role: r.session.user.originalRole }, origin(req));
  return NextResponse.json({ data: feed });
}

export async function DELETE(req: Request) {
  const r = await requireSignedInApi();
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const owner = await ownerFor(r.session, parsed.data.kind, parsed.data.clinicId);
  if (owner instanceof NextResponse) return owner;
  const n = await revokeFeed(owner, { id: r.session.user.id, role: r.session.user.originalRole });
  return NextResponse.json({ data: { revoked: n } });
}
