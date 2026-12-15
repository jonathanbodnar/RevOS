/**
 * Calendar links (ICS) that Google Calendar subscribes to: no Google sign-in,
 * just a secret URL per person or per clinic.
 *
 *  - A person's link: their own days on the team schedule, the consults at
 *    the clinics they're working those days, and the consults they booked.
 *  - A clinic's link: its consults and its team's days.
 *
 * Consults show the patient as first name and last initial (like the flash
 * sheet), the clinic and the time. Never a phone number or a note.
 *
 * Tokens are 32 random bytes (base64url). Lookups use a sha256 of the token;
 * an encrypted copy lets the owner copy the link again. A new link turns the
 * old one off (rotate), and a link can be turned off on its own.
 */
import crypto from "crypto";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { decryptField, encryptField, isDecryptFailure } from "../encryption";
import { addDays, dayInTz, type Day } from "../call-center/time";
import { createRateLimiter } from "../rate-limit";
import { buildIcs, type IcsEvent } from "./ics";
import { shortName } from "./bookings";
import { loadScheduleSettings } from "./settings";
import { SCHEDULE_TIMEZONE, shiftText } from "./team";
import { CONSULT_MINUTES } from "./bookings-server";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const HOST = "revosportal.com";

export function newFeedToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashFeedToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function isFeedToken(v: unknown): v is string {
  return typeof v === "string" && TOKEN_RE.test(v);
}

/** The link to subscribe to. NEXT_PUBLIC_APP_URL wins over the request origin. */
export function feedUrl(token: string, origin?: string | null): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || origin || "").replace(/\/+$/, "");
  return `${base}/api/calendar/${token}.ics`;
}

/** Feed fetches per IP and per link (Google polls a few times an hour at most). */
export const FEED_LIMITS = { perIp: createRateLimiter(120, 10 * 60_000), perFeed: createRateLimiter(30, 10 * 60_000) };

export type FeedOwner = { kind: "user"; userId: string } | { kind: "clinic"; clinicId: string };

export type FeedView = { id: string; url: string | null; createdAt: string; lastFetchedAt: string | null };

function ownerWhere(owner: FeedOwner) {
  return owner.kind === "user" ? { kind: "user", userId: owner.userId } : { kind: "clinic", clinicId: owner.clinicId };
}

/** The live link for an owner, if there is one. */
export async function currentFeed(owner: FeedOwner, origin?: string | null): Promise<FeedView | null> {
  const row = await prisma.calendarFeed.findFirst({ where: { ...ownerWhere(owner), revokedAt: null }, orderBy: { createdAt: "desc" } });
  if (!row) return null;
  const token = decryptField(row.tokenEnc);
  return {
    id: row.id,
    url: token && !isDecryptFailure(token) ? feedUrl(token, origin) : null,
    createdAt: row.createdAt.toISOString(),
    lastFetchedAt: row.lastFetchedAt?.toISOString() ?? null,
  };
}

/** Make a new link (turning off the old one). */
export async function createFeed(owner: FeedOwner, actor: { id: string; role: string }, origin?: string | null): Promise<FeedView> {
  const token = newFeedToken();
  const now = new Date();
  const [, row] = await prisma.$transaction([
    prisma.calendarFeed.updateMany({ where: { ...ownerWhere(owner), revokedAt: null }, data: { revokedAt: now } }),
    prisma.calendarFeed.create({
      data: {
        kind: owner.kind,
        userId: owner.kind === "user" ? owner.userId : null,
        clinicId: owner.kind === "clinic" ? owner.clinicId : null,
        tokenHash: hashFeedToken(token),
        tokenEnc: encryptField(token) ?? token,
        createdById: actor.id,
      },
    }),
  ]);
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: owner.kind === "clinic" ? owner.clinicId : null,
    action: "calendar_feed.create",
    targetType: "CalendarFeed",
    targetId: row.id,
    metadata: { kind: owner.kind },
  });
  return { id: row.id, url: feedUrl(token, origin), createdAt: row.createdAt.toISOString(), lastFetchedAt: null };
}

/** Turn the live link off. */
export async function revokeFeed(owner: FeedOwner, actor: { id: string; role: string }): Promise<number> {
  const r = await prisma.calendarFeed.updateMany({ where: { ...ownerWhere(owner), revokedAt: null }, data: { revokedAt: new Date() } });
  if (r.count) {
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId: owner.kind === "clinic" ? owner.clinicId : null,
      action: "calendar_feed.revoke",
      targetType: "CalendarFeed",
      metadata: { kind: owner.kind },
    });
  }
  return r.count;
}

// ── The calendar itself ──────────────────────────────────────────────────────

type ShiftRow = { id: string; day: string; kind: string; label: string; hours: string | null; tentative: boolean; clinic: { name: string } | null };
type LeadRow = { id: string; firstName: string | null; lastName: string | null; apptAt: Date | null; clinicId: string; stage: string };

function shiftEvents(rows: ShiftRow[]): IcsEvent[] {
  return rows.map((s) => ({
    uid: `shift-${s.id}@${HOST}`,
    kind: "all_day",
    day: s.day,
    summary: s.clinic && s.kind !== "out" ? `${shiftText(s)} at ${s.clinic.name}` : shiftText(s),
    tentative: s.tentative,
  }));
}

function consultEvents(rows: LeadRow[], clinicName: Map<string, string>): IcsEvent[] {
  return rows
    .filter((l) => l.apptAt)
    .map((l) => ({
      uid: `consult-${l.id}@${HOST}`,
      kind: "timed",
      start: l.apptAt!,
      end: new Date(l.apptAt!.getTime() + CONSULT_MINUTES * 60_000),
      summary: `Consult: ${shortName(l.firstName, l.lastName)}`,
      location: clinicName.get(l.clinicId) ?? null,
      description: l.stage === "showed" ? "Showed." : "Booked by the RevOS call center.",
    }));
}

const CONSULT_STAGES = ["booked", "showed"];

/**
 * The ICS text for a token, or null when the link doesn't exist or is off.
 * Records when it was last fetched (and logs a fetch at most once an hour).
 */
export async function feedCalendar(token: string, now = new Date()): Promise<{ ics: string; feedId: string } | null> {
  if (!isFeedToken(token)) return null;
  const feed = await prisma.calendarFeed.findUnique({ where: { tokenHash: hashFeedToken(token) } });
  if (!feed || feed.revokedAt) return null;

  const settings = await loadScheduleSettings();
  const today = dayInTz(now, SCHEDULE_TIMEZONE);
  const from: Day = addDays(today, -settings.feedDaysBack);
  const to: Day = addDays(today, settings.feedDaysAhead);
  const fromAt = new Date(`${from}T00:00:00Z`);
  const toAt = new Date(`${addDays(to, 1)}T12:00:00Z`);
  const clinics = await prisma.clinic.findMany({ select: { id: true, name: true, isActive: true } });
  const clinicName = new Map(clinics.map((c) => [c.id, c.name]));
  const shiftSelect = { id: true, day: true, kind: true, label: true, hours: true, tentative: true, clinic: { select: { name: true } } } as const;
  const leadSelect = { id: true, firstName: true, lastName: true, apptAt: true, clinicId: true, stage: true } as const;

  let name = "RevOS";
  let events: IcsEvent[] = [];
  if (feed.kind === "clinic" && feed.clinicId) {
    const clinic = clinics.find((c) => c.id === feed.clinicId);
    if (!clinic?.isActive) return null;
    name = `${clinic.name} · RevOS`;
    const [shifts, leads] = await Promise.all([
      prisma.teamShift.findMany({ where: { clinicId: clinic.id, day: { gte: from, lte: to } }, select: shiftSelect, take: 3000 }),
      prisma.lead.findMany({
        where: { clinicId: clinic.id, stage: { in: CONSULT_STAGES }, apptAt: { gte: fromAt, lt: toAt } },
        select: leadSelect,
        take: 3000,
      }),
    ]);
    events = [...shiftEvents(shifts), ...consultEvents(leads, clinicName)];
  } else if (feed.kind === "user" && feed.userId) {
    const user = await prisma.user.findUnique({ where: { id: feed.userId }, select: { id: true, isActive: true, name: true, implementorId: true } });
    if (!user?.isActive) return null;
    name = "My RevOS schedule";
    const who = [{ userId: user.id }, ...(user.implementorId ? [{ implementorId: user.implementorId }] : [])];
    const shifts = await prisma.teamShift.findMany({ where: { day: { gte: from, lte: to }, OR: who }, select: { ...shiftSelect, clinicId: true }, take: 3000 });
    // Consults at the clinics they're working, on those days.
    const working = shifts.filter((s) => s.clinicId && (s.kind === "on_site" || s.kind === "remote"));
    const byClinic = new Map<string, Set<string>>();
    for (const s of working) {
      const set = byClinic.get(s.clinicId!) ?? new Set<string>();
      set.add(s.day);
      byClinic.set(s.clinicId!, set);
    }
    const atClinics = byClinic.size
      ? await prisma.lead.findMany({
          where: { clinicId: { in: Array.from(byClinic.keys()) }, stage: { in: CONSULT_STAGES }, apptAt: { gte: fromAt, lt: toAt } },
          select: leadSelect,
          take: 3000,
        })
      : [];
    const onTheirDays = atClinics.filter((l) => l.apptAt && byClinic.get(l.clinicId)?.has(dayInTz(l.apptAt, SCHEDULE_TIMEZONE)));
    // And the consults they booked themselves (call center).
    const booked = await prisma.consultBooking.findMany({
      where: { bookedById: user.id, cancelledAt: null, apptAt: { gte: fromAt, lt: toAt } },
      select: { leadId: true },
      take: 3000,
    });
    const bookedLeads = booked.length
      ? await prisma.lead.findMany({
          where: { id: { in: Array.from(new Set(booked.map((b) => b.leadId))) }, stage: { in: CONSULT_STAGES }, apptAt: { gte: fromAt, lt: toAt } },
          select: leadSelect,
        })
      : [];
    const seen = new Set<string>();
    const leads = [...onTheirDays, ...bookedLeads].filter((l) => !seen.has(l.id) && !!seen.add(l.id));
    events = [...shiftEvents(shifts), ...consultEvents(leads, clinicName)];
  } else {
    return null;
  }

  const last = feed.lastFetchedAt?.getTime() ?? 0;
  if (now.getTime() - last > 60 * 60_000) {
    await prisma.calendarFeed.update({ where: { id: feed.id }, data: { lastFetchedAt: now } });
    await logAudit({
      actorId: feed.userId,
      actorRole: "CALENDAR_LINK",
      clinicId: feed.clinicId,
      action: "calendar_feed.fetch",
      targetType: "CalendarFeed",
      targetId: feed.id,
      metadata: { kind: feed.kind, events: events.length },
    });
  }
  return { ics: buildIcs(name, events, now), feedId: feed.id };
}
