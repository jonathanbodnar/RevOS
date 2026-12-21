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
import { logAudit } from "../audit";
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
  /** Submits per link (each posts to Slack and updates the call center). */
  submit: { max: 10, windowMs: 60 * 60_000 },
};

export const hashFlashToken = (token: string) => crypto.createHash("sha256").update(token, "utf8").digest("hex");

export function flashLinkUrl(token: string, origin?: string | null): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || origin || "").replace(/\/+$/, "");
  return `${base}/f/${token}`;
}

/** A new link for an implementor (the old one stops working). */
export async function createFlashLink(implementorId: string, now = new Date()): Promise<string> {
  const imp = await prisma.implementor.findUnique({ where: { id: implementorId }, select: { name: true } });
  if (!imp) throw new Error("No such implementor.");
  // Who it files as comes first, so a failure here leaves the old link as it was.
  if (!(await linkUser(implementorId))) {
    const hasReal = await prisma.user.count({ where: { implementorId, role: "IMPLEMENTOR", NOT: { email: { endsWith: PLACEHOLDER_DOMAIN } } } });
    if (hasReal) throw new Error("Their login is turned off. Turn it back on in Admin → Users first.");
    await ensurePlaceholder(implementorId, imp.name);
    if (!(await linkUser(implementorId))) throw new Error("Couldn't set up the link's login. Try again.");
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const enc = encryptField(token);
  if (!enc) throw new Error("Could not store the link.");
  await prisma.implementor.update({
    where: { id: implementorId },
    data: { flashLinkHash: hashFlashToken(token), flashLinkEnc: enc, flashLinkAt: now, flashLinkUsedAt: null },
  });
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

export const PLACEHOLDER_DOMAIN = "@revosportal.invalid";
export const isPlaceholderEmail = (email: string) => email.endsWith(PLACEHOLDER_DOMAIN);
const placeholderEmail = (implementorId: string) => `flash-link+${implementorId}${PLACEHOLDER_DOMAIN}`;

/**
 * The login the link files reports as, or null when the link is off for it:
 *  - the implementor has a real IMPLEMENTOR login: its first active one (the
 *    same login as their dashboard, so there's one report a day); none active
 *    means they were turned off, and so is the link;
 *  - no real login yet: the sign-in-less one made with the link, while active.
 * Never creates anything (createFlashLink does).
 */
export async function linkUser(implementorId: string): Promise<FlashUser | null> {
  const imp = await prisma.implementor.findUnique({ where: { id: implementorId }, select: { id: true, name: true } });
  if (!imp) return null;
  const users = await prisma.user.findMany({
    where: { implementorId, role: "IMPLEMENTOR" },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, email: true, isActive: true },
  });
  const real = users.filter((u) => !isPlaceholderEmail(u.email));
  const u = real.length ? real.find((x) => x.isActive) : users.find((x) => isPlaceholderEmail(x.email) && x.isActive);
  if (!u) return null;
  return { id: u.id, name: u.name?.trim() || imp.name, implementorId, implementorName: imp.name };
}

/** The sign-in-less login for an implementor without one (made with their first link). */
async function ensurePlaceholder(implementorId: string, name: string): Promise<void> {
  const email = placeholderEmail(implementorId);
  await prisma.user.upsert({
    where: { email },
    create: { email, passwordHash: await hashPassword(crypto.randomBytes(32).toString("hex")), name, role: "IMPLEMENTOR", implementorId },
    // Making a link means it should work: its sign-in-less login is on again.
    update: { isActive: true },
  });
}

export type FoundFlashLink = { implementor: { id: string; name: string }; user: FlashUser };

/** A live link by its token, or null: the implementor active and their login on. Never throws for a bad token. */
export async function findFlashLink(token: unknown): Promise<FoundFlashLink | null> {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const imp = await prisma.implementor.findUnique({ where: { flashLinkHash: hashFlashToken(token) }, select: { id: true, name: true, isActive: true } });
  if (!imp || !imp.isActive) return null;
  const user = await linkUser(imp.id);
  if (!user) return null;
  return { implementor: { id: imp.id, name: imp.name }, user };
}

/** Guard for /api/public/flash/[token]/…: a live link, under the rate limits. */
export async function requireFlashLinkApi(
  req: Request,
  params: Promise<{ token?: unknown }>,
  opts: { submit?: boolean } = {},
): Promise<{ link: FoundFlashLink; ip: string } | { error: NextResponse }> {
  const p = await requireStringParams(params, ["token"] as const);
  if (!p.ok) return { error: p.response };
  const ip = clientIp(req);
  const tooMany = () => NextResponse.json({ error: "Too many tries. Wait a few minutes and try again." }, { status: 429 });
  if (rateLimited(`flash-ip:${ip}`, FLASH_LINK_LIMITS.ip)) return { error: tooMany() };
  const link = await findFlashLink(p.value.token);
  if (!link) {
    // A retired or made-up link still being tried (no token is kept).
    if (!rateLimited(`flash-rejected-log:${ip}`, { max: 5, windowMs: 10 * 60_000 })) {
      await logAudit({ actorRole: "PUBLIC", action: "flash_link.rejected", targetType: "Implementor", metadata: { why: "invalid_or_off" } });
    }
    return { error: NextResponse.json({ error: LINK_GONE }, { status: 404 }) };
  }
  if (rateLimited(`flash-write:${link.implementor.id}:${ip}`, FLASH_LINK_LIMITS.write)) return { error: tooMany() };
  if (opts.submit && rateLimited(`flash-submit:${link.implementor.id}`, FLASH_LINK_LIMITS.submit)) return { error: tooMany() };
  // When it was last used, at most once a minute.
  await prisma.implementor
    .updateMany({ where: { id: link.implementor.id, OR: [{ flashLinkUsedAt: null }, { flashLinkUsedAt: { lt: new Date(Date.now() - 60_000) } }] }, data: { flashLinkUsedAt: new Date() } })
    .catch(() => undefined);
  return { link, ip };
}

/**
 * The clinics a link (and, on top of their FlashAccess, an implementor's
 * login) may file for around `day`: where the implementor is assigned in the
 * week either side (schedule or usual clinic). Active clinics only, by name.
 */
export async function linkClinics(implementorId: string, _userIds: string[], day: Day): Promise<{ id: string; name: string; state: string | null }[]> {
  // Only where they're assigned that week (their usual clinic and the schedule), never clinics granted by hand.
  const days = await implementorAssignments(implementorId, addDays(day, -7), addDays(day, 7));
  const ids = new Set<string>(days.flatMap((d) => [d.clinicId, ...d.alsoAt.map((a) => a.clinicId)]).filter((x): x is string => !!x));
  if (!ids.size) return [];
  return prisma.clinic.findMany({ where: { id: { in: [...ids] }, isActive: true }, select: { id: true, name: true, state: true }, orderBy: { name: "asc" } });
}

/** A link opens today, and yesterday until it's submitted (the clinic's days). */
export function linkDayAllowed(day: Day, today: Day): boolean {
  return day === today || day === addDays(today, -1);
}
