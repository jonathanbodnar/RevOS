/**
 * Runs the anomaly checks and keeps the Anomaly table in step with what they
 * find (nightly from /api/cron/churn, or "Run checks now" on the page):
 *  - a new finding opens an item;
 *  - a finding the checks no longer report clears its open or snoozed item;
 *  - a resolved item stays resolved while its facts read the same, and
 *    reopens when they change (a new fingerprint) or after it had cleared.
 * A check that throws, or that the time budget leaves unrun, is skipped and
 * its items are left exactly as they were.
 *
 * Two runs at once are harmless: new items go in with skipDuplicates on the
 * (kind, targetKey) unique key, and every change to an existing item only
 * lands if the item is still in the state this run read.
 */
import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { allChecks } from "./index";
import type { AnomalyCheck, AnomalyItem } from "./types";

/** One item per kind per patient; items without a patient are keyed by their href. */
export function anomalyKey(item: Pick<AnomalyItem, "customerId" | "href">): string {
  return item.customerId ? `customer:${item.customerId}` : `href:${item.href}`;
}

/** The facts as they read: a change reopens a resolved item. */
export function anomalyFingerprint(item: Pick<AnomalyItem, "title" | "detail">): string {
  return crypto.createHash("sha256").update(`${item.title}\n${item.detail}`).digest("hex").slice(0, 32);
}

export type AnomalyRunSummary = {
  checks: number;
  failed: string[];
  /** Checks the time budget left unrun (their items are untouched). */
  notRun: string[];
  found: number;
  opened: number;
  reopened: number;
  cleared: number;
  ms: number;
};

const BATCH = 500;

export async function runAnomalyChecks(
  now: Date,
  checks: AnomalyCheck[] = allChecks,
  opts: { timeBudgetMs?: number } = {},
): Promise<AnomalyRunSummary> {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 40_000;
  const found = new Map<string, AnomalyItem & { key: string }>();
  const ran: string[] = [];
  const failed: string[] = [];
  const notRun: string[] = [];
  for (const check of checks) {
    if (Date.now() - started > budget) {
      notRun.push(check.kind);
      continue;
    }
    try {
      const items = await check.run(now);
      ran.push(check.kind);
      for (const item of items) {
        if (item.kind !== check.kind) continue;
        const key = anomalyKey(item);
        const id = `${item.kind}|${key}`;
        if (!found.has(id)) found.set(id, { ...item, key });
      }
    } catch (e) {
      failed.push(check.kind);
      console.error(`[anomalies] check ${check.kind} failed`, e);
    }
  }

  const existing = ran.length ? await prisma.anomaly.findMany({ where: { kind: { in: ran } } }) : [];
  const byId = new Map(existing.map((a) => [`${a.kind}|${a.targetKey}`, a]));
  let reopened = 0;
  const unchanged: string[] = [];
  const fresh: Prisma.AnomalyCreateManyInput[] = [];
  for (const [id, item] of found) {
    const fingerprint = anomalyFingerprint(item);
    const facts = {
      clinicId: item.clinicId,
      customerId: item.customerId,
      title: item.title.slice(0, 300),
      detail: item.detail.slice(0, 2000),
      href: item.href,
      since: item.since,
      fingerprint,
      lastSeenAt: now,
    };
    const row = byId.get(id);
    if (!row) {
      fresh.push({ kind: item.kind, targetKey: item.key, ...facts, status: "open", firstSeenAt: now });
      continue;
    }
    const reopen = row.status === "cleared" || (row.status === "resolved" && row.fingerprint !== fingerprint);
    const same =
      !reopen &&
      row.fingerprint === fingerprint &&
      row.href === item.href &&
      row.clinicId === item.clinicId &&
      row.since.getTime() === item.since.getTime();
    if (same) {
      unchanged.push(row.id);
      continue;
    }
    // Only if nobody resolved or snoozed it since this run read it.
    const res = await prisma.anomaly.updateMany({
      where: { id: row.id, status: row.status },
      data: {
        ...facts,
        ...(reopen ? { status: "open", resolvedAt: null, resolvedById: null, clearedAt: null, snoozedUntil: null } : {}),
      },
    });
    if (reopen && res.count) reopened++;
  }

  let opened = 0;
  for (let i = 0; i < fresh.length; i += BATCH) {
    const res = await prisma.anomaly.createMany({ data: fresh.slice(i, i + BATCH), skipDuplicates: true });
    opened += res.count;
  }
  for (let i = 0; i < unchanged.length; i += BATCH) {
    await prisma.anomaly.updateMany({ where: { id: { in: unchanged.slice(i, i + BATCH) } }, data: { lastSeenAt: now } });
  }

  const gone = existing.filter((a) => !found.has(`${a.kind}|${a.targetKey}`) && (a.status === "open" || a.status === "snoozed"));
  let cleared = 0;
  for (let i = 0; i < gone.length; i += BATCH) {
    const res = await prisma.anomaly.updateMany({
      // Still open or snoozed: a resolve made meanwhile stands.
      where: { id: { in: gone.slice(i, i + BATCH).map((a) => a.id) }, status: { in: ["open", "snoozed"] } },
      data: { status: "cleared", clearedAt: now },
    });
    cleared += res.count;
  }
  return {
    checks: checks.length,
    failed,
    notRun,
    found: found.size,
    opened,
    reopened,
    cleared,
    ms: Date.now() - started,
  };
}
