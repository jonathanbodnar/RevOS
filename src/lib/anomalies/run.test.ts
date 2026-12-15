import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { anomalyKey, runAnomalyChecks } from "./run";
import type { AnomalyCheck, AnomalyItem } from "./types";

// Keeping the queue in step with the checks: new findings open, ones no
// longer found clear, resolved items stay resolved until their facts change,
// and a check that fails leaves its items alone.

const day = (n: number) => new Date(Date.UTC(2027, 0, n, 11));
let restore: () => void;
let db: MemoryDb;
beforeEach(() => {
  restore = isolatePrisma();
  db = memoryDb(["anomaly"], { now: () => day(20) });
  mock.method(console, "error", () => {});
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

const item = (customerId: string | null, detail = "Card saved Jan 1, 2027.", over: Partial<AnomalyItem> = {}): AnomalyItem => ({
  kind: "k",
  clinicId: "clinic-1",
  customerId,
  title: "Card on file, no plan",
  detail,
  since: day(1),
  href: customerId ? `/clinic/customers/${customerId}` : "/admin/flash-reports/fr1",
  ...over,
});
const check = (items: () => AnomalyItem[], kind = "k"): AnomalyCheck => ({ kind, label: "Test", run: async () => items() });
const status = () => Object.fromEntries(db.rows("anomaly").map((a) => [a.targetKey, a.status]));

test("one item per kind per patient; without a patient, the link is the key", () => {
  assert.equal(anomalyKey(item("c1")), "customer:c1");
  assert.equal(anomalyKey(item(null)), "href:/admin/flash-reports/fr1");
});

test("open, stay, resolve, reopen on new facts, clear when gone", async () => {
  let found = [item("c1"), item("c2"), item("c2", "a second finding for the same patient")];
  const checks = [check(() => found)];

  const first = await runAnomalyChecks(day(20), checks);
  assert.deepEqual([first.found, first.opened, first.cleared], [2, 2, 0]);
  assert.deepEqual(status(), { "customer:c1": "open", "customer:c2": "open" });

  const again = await runAnomalyChecks(day(21), checks);
  assert.deepEqual([again.opened, again.reopened, again.cleared], [0, 0, 0]);
  assert.equal(db.rows("anomaly").length, 2);

  // Lisa resolves c1: the same facts don't bring it back.
  const c1 = db.rows("anomaly", { targetKey: "customer:c1" })[0];
  c1.status = "resolved";
  await runAnomalyChecks(day(22), checks);
  assert.equal(status()["customer:c1"], "resolved");

  // New facts reopen it.
  found = [item("c1", "Card saved Jan 1, 2027. A second card Jan 21, 2027."), item("c2")];
  const changed = await runAnomalyChecks(day(23), checks);
  assert.equal(changed.reopened, 1);
  assert.equal(status()["customer:c1"], "open");

  // c2 fixed: its item clears; if it comes back, it's open again.
  found = [item("c1", "Card saved Jan 1, 2027. A second card Jan 21, 2027.")];
  assert.equal((await runAnomalyChecks(day(24), checks)).cleared, 1);
  assert.equal(status()["customer:c2"], "cleared");
  found = [item("c1", "Card saved Jan 1, 2027. A second card Jan 21, 2027."), item("c2")];
  assert.equal((await runAnomalyChecks(day(25), checks)).reopened, 1);
  assert.equal(status()["customer:c2"], "open");
});

test("a snoozed item stays snoozed while it's still found; a failing check leaves its items alone", async () => {
  let fail = false;
  const checks = [
    check(() => {
      if (fail) throw new Error("boom");
      return [item("c1")];
    }),
    check(() => [], "other"),
  ];
  await runAnomalyChecks(day(20), checks);
  db.rows("anomaly")[0].status = "snoozed";
  await runAnomalyChecks(day(21), checks);
  assert.equal(status()["customer:c1"], "snoozed");

  fail = true;
  const run = await runAnomalyChecks(day(22), checks);
  assert.deepEqual(run.failed, ["k"]);
  assert.equal(status()["customer:c1"], "snoozed", "not cleared because its check didn't run");
});

test("checks the time budget leaves unrun are reported and their items left alone", async () => {
  const slow: AnomalyCheck = {
    kind: "slow",
    label: "Slow",
    run: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return [];
    },
  };
  await runAnomalyChecks(day(20), [check(() => [item("c1", undefined, { kind: "late" })], "late")]);
  assert.equal(db.rows("anomaly")[0].status, "open");
  // The slow check uses up the budget; "late" isn't run, so its item isn't cleared.
  const run = await runAnomalyChecks(day(21), [slow, check(() => [], "late")], { timeBudgetMs: 10 });
  assert.deepEqual(run.notRun, ["late"]);
  assert.equal(db.rows("anomaly")[0].status, "open");
});

test("a resolve made while a run is going stands", async () => {
  await runAnomalyChecks(day(20), [check(() => [item("c1")])]);
  // The run reads the item as open, then someone resolves it before the run clears it.
  const anomalies = Reflect.get(prisma, "anomaly") as { findMany: (a: unknown) => Promise<Record<string, unknown>[]> };
  const read = anomalies.findMany;
  Reflect.set(anomalies, "findMany", async (a: unknown) => {
    const rows = (await read(a)).map((r) => ({ ...r }));
    db.rows("anomaly")[0].status = "resolved";
    return rows;
  });
  const run = await runAnomalyChecks(day(21), [check(() => [])]);
  assert.equal(run.cleared, 0);
  assert.equal(db.rows("anomaly")[0].status, "resolved");
});

test("items with another check's kind are ignored", async () => {
  const run = await runAnomalyChecks(day(20), [check(() => [item("c1", "x", { kind: "not-mine" })])]);
  assert.equal(run.found, 0);
  assert.equal(db.rows("anomaly").length, 0);
});
