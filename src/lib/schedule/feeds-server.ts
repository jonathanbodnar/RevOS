/**
 * Calendar links (ICS) that Google Calendar subscribes to: no Google sign-in,
 * just a secret URL. Every link belongs to one person:
 *
 *  - Their own link: their days on the team schedule, the consults at the
 *    clinics they're working those days, and the consults they booked, only
 *    ever for clinics they can access (providers: their days only).
 *  - Their link to a clinic: its consults and its team's days, for staff who
 *    may see that clinic's bookings (super admins, the clinic's agents, its
 *    clinic admins).
 *
 * Every fetch re-checks the owner: deactivated, or no longer allowed at the
 * clinic, and the link shows nothing (404). Consults show first name and last
 * initial, the clinic and the time; never a phone number or a note.
 *
 * Tokens are 32 random bytes (base64url). Lookups use a sha256 of the token;
 * an encrypted copy lets the owner copy the link again. One working link per
 * person (and clinic): `liveKey` is unique, so pressing "New link" twice
 * can't leave a second, hidden link working.
 */
import crypto from "crypto";
import { Prisma } from "@prisma/client";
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
import { canHaveFeed, feedClinicsOf, loadFeedUser, mayHaveClinicFeed } from "./access";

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

/** Whose link it is, and for which clinic (a clinic link). */
export type FeedOwner = { kind: "user"; userId: string } | { kind: "clinic"; userId: string; clinicId: string };

export type FeedView = { id: string; url: string | null; createdAt: string; lastFetchedAt: string | null };

export function liveKeyOf(owner: FeedOwner): string {
  return `${owner.kind}|${owner.userId}|${owner.kind === "clinic" ? owner.clinicId : ""}`;
}

/** The working link for an owner, if there is one. */
export async function currentFeed(owner: FeedOwner, origin?: string | null): Promise<FeedView | null> {
  const row = await prisma.calendarFeed.findUnique({ where: { liveKey: liveKeyOf(owner) } });
  if (!row || row.revokedAt) return null;
  const token = decryptField(row.tokenEnc);
  return {
    id: row.id,
    url: token && !isDecryptFailure(token) ? feedUrl(token, origin) : null,
    createdAt: row.createdAt.toISOString(),
    lastFetchedAt: row.lastFetchedAt?.toISOString() ?? null,
  };
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/** Make a new link, turning off the old one. Two at once: the later one wins and the other is off. */
export async function createFeed(owner: FeedOwner, actor: { id: string; role: string }, origin?: string | null): Promise<FeedView> {
  const liveKey = liveKeyOf(owner);
  for (let attempt = 0; ; attempt++) {
    const token = newFeedToken();
    const now = new Date();
    try {
      const [, row] = await prisma.$transaction([
        prisma.calendarFeed.updateMany({ where: { liveKey }, data: { liveKey: null, revokedAt: now } }),
        prisma.calendarFeed.create({
          data: {
            kind: owner.kind,
            userId: owner.userId,
            clinicId: owner.kind === "clinic" ? owner.clinicId : null,
            tokenHash: hashFeedToken(token),
            tokenEnc: encryptField(token) ?? token,
            liveKey,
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
    } catch (e) {
      // Another "New link" committed first: turn that one off and try again.
      if (!isUniqueViolation(e) || attempt >= 3) throw e;
    }
  }
}

/** Turn the working link off. */
export async function revokeFeed(owner: FeedOwner, actor: { id: string; role: string }): Promise<number> {
  const r = await prisma.calendarFeed.updateMany({ where: { liveKey: liveKeyOf(owner) }, data: { liveKey: null, revokedAt: new Date() } });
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
 * The ICS text for a token, or null when the link doesn't exist, is off, or
 * its owner may no longer use it. Records when it was last fetched (and logs
 * a fetch at most once an hour).
 */
export async function feedCalendar(token: string, now = new Date()): Promise<{ ics: string; feedId: string } | null> {
  if (!isFeedToken(token)) return null;
  const feed = await prisma.calendarFeed.findUnique({ where: { tokenHash: hashFeedToken(token) } });
  if (!feed || feed.revokedAt || !feed.userId) return null;
  const owner = await loadFeedUser(feed.userId);
  if (!owner || !owner.isActive || !canHaveFeed(owner.role)) return null;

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
    if (!clinic?.isActive || !(await mayHaveClinicFeed(owner, clinic.id))) return null;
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
  } else if (feed.kind === "user") {
    name = "My RevOS schedule";
    const access = await feedClinicsOf(owner);
    const allowed = (clinicId: string) => (access === "all" || access.includes(clinicId)) && clinics.find((c) => c.id === clinicId)?.isActive === true;
    const user = await prisma.user.findUnique({ where: { id: owner.id }, select: { implementorId: true } });
    const who = [{ userId: owner.id }, ...(user?.implementorId ? [{ implementorId: user.implementorId }] : [])];
    const shifts = await prisma.teamShift.findMany({ where: { day: { gte: from, lte: to }, OR: who }, select: { ...shiftSelect, clinicId: true }, take: 3000 });
    // Consults at the clinics they're working (and can access), on those days.
    const byClinic = new Map<string, Set<string>>();
    for (const s of shifts) {
      if (!s.clinicId || (s.kind !== "on_site" && s.kind !== "remote") || !allowed(s.clinicId)) continue;
      const set = byClinic.get(s.clinicId) ?? new Set<string>();
      set.add(s.day);
      byClinic.set(s.clinicId, set);
    }
    const atClinics = byClinic.size
      ? await prisma.lead.findMany({
          where: { clinicId: { in: Array.from(byClinic.keys()) }, stage: { in: CONSULT_STAGES }, apptAt: { gte: fromAt, lt: toAt } },
          select: leadSelect,
          take: 3000,
        })
      : [];
    const onTheirDays = atClinics.filter((l) => l.apptAt && byClinic.get(l.clinicId)?.has(dayInTz(l.apptAt, SCHEDULE_TIMEZONE)));
    // And the consults they booked themselves, at clinics they can still access.
    const booked =
      access === "all" || access.length
        ? await prisma.consultBooking.findMany({
            where: { bookedById: owner.id, cancelledAt: null, apptAt: { gte: fromAt, lt: toAt }, ...(access === "all" ? {} : { clinicId: { in: access } }) },
            select: { leadId: true },
            take: 3000,
          })
        : [];
    const bookedLeads = booked.length
      ? await prisma.lead.findMany({
          where: { id: { in: Array.from(new Set(booked.map((b) => b.leadId))) }, stage: { in: CONSULT_STAGES }, apptAt: { gte: fromAt, lt: toAt } },
          select: leadSelect,
        })
      : [];
    const seen = new Set<string>();
    const leads = [...onTheirDays, ...bookedLeads].filter((l) => allowed(l.clinicId) && !seen.has(l.id) && !!seen.add(l.id));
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
