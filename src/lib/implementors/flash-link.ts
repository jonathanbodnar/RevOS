/**
 * An implementor's public flash link (/f/<token>): their daily flash form,
 * consults and program revenue in one, with no RevOS login. Made and copied
 * in Admin → Implementors.
 *
 * The token is 32 random bytes, base64url. Lookups use its sha256
 * (Implementor.flashLinkHash); the token is also stored encrypted
 * (flashLinkEnc) so admins can copy the link again. Making a new link retires
 * the old one. A link works while the implementor is active.
 *
 * What a link can do: open the day's form for the clinic the implementor is
 * assigned to (today, or yesterday if it isn't submitted), autosave and
 * submit it. Reports are filed as the implementor's own login; one without a
 * login gets a sign-in-less one made for it (`linkUser`), which an admin can
 * later give an email and password for their dashboard.
 */
import crypto from "crypto";
import { NextResponse } from "next/server";
import { prisma } from "../prisma";
import { decryptField, encryptField, isDecryptFailure } from "../encryption";
import { hashPassword } from "../auth";
import { requireStringParams } from "../route-params";
import { clientIp, rateLimited } from "../call-center/connect-link";
import type { FlashUser } from "../flash/access";
import { addDays, type Day } from "../call-center/time";
import { implementorAssignments } from "./assignments";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const LINK_GONE = "This link no longer works. Ask your RevOS contact for your new one.";
export const FLASH_LINK_LIMITS = {
  ip: { max: 300, windowMs: 10 * 60_000 },
  /** Saves and submits per link and address (autosave runs every few seconds while typing). */
  write: { max: 400, windowMs: 10 * 60_000 },
};

export const hashFlashToken = (token: string) => crypto.createHash("sha256").update(token, "utf8").digest("hex");

export function flashLinkUrl(token: string, origin?: string | null): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || origin || "").replace(/\/+$/, "");
  return `${base}/f/${token}`;
}

/** A new link for an implementor (the old one stops working). */
export async function createFlashLink(implementorId: string, now = new Date()): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  const enc = encryptField(token);
  if (!enc) throw new Error("Could not store the link.");
  await prisma.implementor.update({
    where: { id: implementorId },
    data: { flashLinkHash: hashFlashToken(token), flashLinkEnc: enc, flashLinkAt: now, flashLinkUsedAt: null },
  });
  await linkUser(implementorId);
  return token;
}

export async function revokeFlashLink(implementorId: string): Promise<void> {
  await prisma.implementor.update({ where: { id: implementorId }, data: { flashLinkHash: null, flashLinkEnc: null, flashLinkAt: null } });
}

/** The live link's URL, for admins (null: none, or the token can't be read back). */
export function flashLinkFor(imp: { flashLinkEnc: string | null }, origin?: string | null): string | null {
  if (!imp.flashLinkEnc) return null;
  const token = decryptField(imp.flashLinkEnc);
  return token && !isDecryptFailure(token) && TOKEN_RE.test(token) ? flashLinkUrl(token, origin) : null;
}

/**
 * The login reports from the link are filed as: the implementor's active
 * IMPLEMENTOR login, else one made for the link (no usable password).
 */
export async function linkUser(implementorId: string): Promise<FlashUser> {
  const imp = await prisma.implementor.findUnique({ where: { id: implementorId }, select: { id: true, name: true } });
  if (!imp) throw new Error("No such implementor.");
  const existing = await prisma.user.findFirst({
    where: { implementorId, role: "IMPLEMENTOR", isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, email: true },
  });
  const u =
    existing ??
    (await prisma.user.create({
      data: {
        // Never a real address: this login can't sign in until an admin gives it one.
        email: `flash-link+${implementorId}@revosportal.invalid`,
        passwordHash: await hashPassword(crypto.randomBytes(32).toString("hex")),
        name: imp.name,
        role: "IMPLEMENTOR",
        implementorId,
      },
      select: { id: true, name: true, email: true },
    }));
  return { id: u.id, name: u.name?.trim() || imp.name, implementorId, implementorName: imp.name };
}

export type FoundFlashLink = { implementor: { id: string; name: string } };

/** A live link by its token, or null. Never throws for a bad token. */
export async function findFlashLink(token: unknown): Promise<FoundFlashLink | null> {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const imp = await prisma.implementor.findUnique({ where: { flashLinkHash: hashFlashToken(token) }, select: { id: true, name: true, isActive: true } });
  if (!imp || !imp.isActive) return null;
  return { implementor: { id: imp.id, name: imp.name } };
}

/** Guard for /api/public/flash/[token]/…: a live link, under the rate limits. */
export async function requireFlashLinkApi(
  req: Request,
  params: Promise<{ token?: unknown }>,
): Promise<{ link: FoundFlashLink; ip: string } | { error: NextResponse }> {
  const p = await requireStringParams(params, ["token"] as const);
  if (!p.ok) return { error: p.response };
  const ip = clientIp(req);
  const tooMany = () => NextResponse.json({ error: "Too many tries. Wait a few minutes and try again." }, { status: 429 });
  if (rateLimited(`flash-ip:${ip}`, FLASH_LINK_LIMITS.ip)) return { error: tooMany() };
  const link = await findFlashLink(p.value.token);
  if (!link) return { error: NextResponse.json({ error: LINK_GONE }, { status: 404 }) };
  if (rateLimited(`flash-write:${link.implementor.id}:${ip}`, FLASH_LINK_LIMITS.write)) return { error: tooMany() };
  await prisma.implementor.update({ where: { id: link.implementor.id }, data: { flashLinkUsedAt: new Date() } }).catch(() => undefined);
  return { link, ip };
}

/**
 * The clinics a link may file for around `day`: where the implementor is
 * assigned in the week either side (schedule or usual clinic), and any clinic
 * their logins were given. Active clinics only, by name.
 */
export async function linkClinics(implementorId: string, userIds: string[], day: Day): Promise<{ id: string; name: string; state: string | null }[]> {
  const [days, access, imp] = await Promise.all([
    implementorAssignments(implementorId, addDays(day, -7), addDays(day, 7)),
    userIds.length ? prisma.flashAccess.findMany({ where: { userId: { in: userIds } }, select: { clinicId: true } }) : [],
    prisma.implementor.findUnique({ where: { id: implementorId }, select: { defaultClinicId: true } }),
  ]);
  const ids = new Set<string>([
    ...days.flatMap((d) => [d.clinicId, ...d.alsoAt.map((a) => a.clinicId)]).filter((x): x is string => !!x),
    ...access.map((a) => a.clinicId),
    ...(imp?.defaultClinicId ? [imp.defaultClinicId] : []),
  ]);
  if (!ids.size) return [];
  return prisma.clinic.findMany({ where: { id: { in: [...ids] }, isActive: true }, select: { id: true, name: true, state: true }, orderBy: { name: "asc" } });
}

/** A link opens today, and yesterday until it's submitted (the clinic's days). */
export function linkDayAllowed(day: Day, today: Day): boolean {
  return day === today || day === addDays(today, -1);
}
