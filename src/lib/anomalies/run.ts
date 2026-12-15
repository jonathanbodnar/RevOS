/**
 * Runs the anomaly checks and keeps the Anomaly table in step with what they
 * find (nightly from /api/cron/churn, or "Run checks now" on the page):
 *  - a new finding opens an item;
 *  - a finding the checks no longer report clears its open or snoozed item;
 *  - a resolved item stays resolved while its facts read the same, and
 *    reopens when they change (a new fingerprint) or after it had cleared.
 * A check that throws is skipped and its items are left exactly as they were.
 */
import crypto from "crypto";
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
  found: number;
  opened: number;
  reopened: number;
  cleared: number;
  ms: number;
};

export async function runAnomalyChecks(now: Date, checks: AnomalyCheck[] = allChecks): Promise<AnomalyRunSummary> {
  const started = Date.now();
  const found = new Map<string, AnomalyItem & { key: string }>();
  const ran: string[] = [];
  const failed: string[] = [];
  for (const check of checks) {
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
  let opened = 0;
  let reopened = 0;
  const unchanged: string[] = [];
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
      await prisma.anomaly.create({ data: { kind: item.kind, targetKey: item.key, ...facts, status: "open", firstSeenAt: now } });
      opened++;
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
    await prisma.anomaly.update({
      where: { id: row.id },
      data: {
        ...facts,
        ...(reopen ? { status: "open", resolvedAt: null, resolvedById: null, clearedAt: null, snoozedUntil: null } : {}),
      },
    });
    if (reopen) reopened++;
  }
  if (unchanged.length) {
    await prisma.anomaly.updateMany({ where: { id: { in: unchanged } }, data: { lastSeenAt: now } });
  }

  const gone = existing.filter((a) => !found.has(`${a.kind}|${a.targetKey}`) && (a.status === "open" || a.status === "snoozed"));
  if (gone.length) {
    await prisma.anomaly.updateMany({
      where: { id: { in: gone.map((a) => a.id) } },
      data: { status: "cleared", clearedAt: now },
    });
  }
  return {
    checks: checks.length,
    failed,
    found: found.size,
    opened,
    reopened,
    cleared: gone.length,
    ms: Date.now() - started,
  };
}
