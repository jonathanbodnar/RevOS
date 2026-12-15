/**
 * Keys for the read-only clinic API (/api/v1/clinic/*). A key belongs to one
 * clinic and only reads that clinic's money: earnings, payments, plan status,
 * payouts and invoices. Only its SHA-256 hash is stored; the key itself is
 * shown once, when it's made. Every request is rate-limited; use is
 * audit-logged (clinic_api.request) once per key, endpoint and minute with
 * the call count, by the key's id, never the key.
 */
import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { clientIp, createRateLimiter } from "../rate-limit";

export const KEY_PREFIX = "revos_live_";

/** A new key and what's stored for it. */
export function generateApiKey(): { key: string; prefix: string; keyHash: string } {
  const key = `${KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
  return { key, prefix: key.slice(0, KEY_PREFIX.length + 6), keyHash: hashApiKey(key) };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** The key from `Authorization: Bearer …` (or `X-Api-Key`), if it looks like one. */
export function keyFromRequest(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  const key = m?.[1] ?? req.headers.get("x-api-key")?.trim() ?? "";
  return key.startsWith(KEY_PREFIX) && key.length <= 80 ? key : null;
}

const perKey = createRateLimiter(60, 60_000);
const failuresPerIp = createRateLimiter(20, 60_000);

export type ApiCaller = { keyId: string; clinicId: string };

/** Authenticate an API request. Returns the caller, or the response to send. */
export async function authenticateClinicApi(req: Request, endpoint: string): Promise<ApiCaller | { error: NextResponse }> {
  const ip = clientIp(req);
  if (failuresPerIp.hit(`check:${ip}`, Date.now()) > failuresPerIp.limit * 10) {
    return { error: NextResponse.json({ error: "Too many requests." }, { status: 429 }) };
  }
  const key = keyFromRequest(req);
  const row = key ? await prisma.clinicApiKey.findUnique({ where: { keyHash: hashApiKey(key) }, select: { id: true, clinicId: true, revokedAt: true, lastUsedAt: true } }) : null;
  if (!row || row.revokedAt) {
    if (failuresPerIp.hit(ip) > failuresPerIp.limit) {
      return { error: NextResponse.json({ error: "Too many requests." }, { status: 429 }) };
    }
    return { error: NextResponse.json({ error: "Missing or invalid API key." }, { status: 401 }) };
  }
  if (perKey.hit(row.id) > perKey.limit) {
    return { error: NextResponse.json({ error: "Rate limit: 60 requests a minute per key." }, { status: 429 }) };
  }
  const now = new Date();
  // lastUsedAt at most once a minute, so a busy key doesn't write on every call.
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.clinicApiKey.update({ where: { id: row.id }, data: { lastUsedAt: now } }).catch(() => {});
  }
  await auditUse(row.id, row.clinicId, endpoint, now.getTime());
  return { keyId: row.id, clinicId: row.clinicId };
}

/** Calls per key and endpoint in its current minute (per server instance). */
const usage = new Map<string, { since: number; calls: number }>();

/**
 * At most one clinic_api.request row per key, endpoint and minute: the first
 * call of a minute writes it, carrying how many calls the previous logged
 * minute had (`previousCalls`, from `previousSince`).
 */
export async function auditUse(keyId: string, clinicId: string, endpoint: string, now: number = Date.now()) {
  const k = `${keyId}:${endpoint}`;
  const u = usage.get(k);
  if (u && now - u.since < 60_000) {
    u.calls += 1;
    return;
  }
  if (usage.size > 10_000) for (const [key, v] of usage) if (now - v.since >= 60_000) usage.delete(key);
  usage.set(k, { since: now, calls: 1 });
  await logAudit({
    actorId: null,
    actorRole: "API_KEY",
    clinicId,
    action: "clinic_api.request",
    targetType: "ClinicApiKey",
    targetId: keyId,
    metadata: { endpoint, previousCalls: u?.calls ?? 0, previousSince: u ? new Date(u.since).toISOString() : null },
  });
}

/** `?limit` (1–200, default 50) and an opaque `?cursor`. */
export function pageParams(url: URL): { limit: number; cursor: string | null } {
  const n = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(n) ? Math.min(200, Math.max(1, n)) : 50;
  const cursor = url.searchParams.get("cursor");
  return { limit, cursor: cursor && cursor.length <= 200 ? cursor : null };
}
