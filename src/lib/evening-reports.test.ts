import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { implementorDayText, runEveningReport } from "./evening-reports";

// The evening Slack reports: once a day from their hour, to the channel set,
// counts and staff names only. Made-up names.

type Row = Record<string, unknown>;
let restorePrisma: () => void;
let audits: Row[];
let posts: { channel: string; text: string }[];
let settings: Row | null;
let reports: Row[];
let shifts: Row[];

// Monday Dec 21, 2026: 5:30 PM, 6:10 PM and 7:05 PM Central.
const at = (hhmm: string) => new Date(`2026-12-21T${hhmm}:00-06:00`);

beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  posts = [];
  settings = { slackImplementorChannel: "#implementors", slackCallCenterChannel: "#call-center" };
  reports = [];
  shifts = [];
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  mock.method(prisma.callCenterSettings, "findUnique", async () => settings);
  mock.method(prisma.auditLog, "create", async ({ data }: { data: Row }) => (audits.push(data), data));
  mock.method(prisma.auditLog, "findMany", async ({ where }: { where: Row }) => audits.filter((a) => a.action === where.action && a.targetId === where.targetId));
  mock.method(prisma.flashReport, "findMany", async () => reports);
  mock.method(prisma.teamShift, "findMany", async () => shifts);
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { channel: string; text: string };
    posts.push(b);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
  delete process.env.SLACK_BOT_TOKEN;
});

const report = (over: Row = {}): Row => ({
  clinicId: "clinic-a",
  userId: "user-1",
  implementorId: "imp-1",
  submittedAt: new Date(),
  clinic: { name: "Oak Clinic" },
  implementor: { name: "Sam Rivera" },
  user: { name: "Sam Rivera", email: "sam@example.com" },
  consults: [
    { status: "sold", downPaymentCents: 75000, method: "revos", rpaFiled: true },
    { status: "not_sold", downPaymentCents: null, method: null, rpaFiled: false },
    { status: "nq", downPaymentCents: null, method: null, rpaFiled: false },
  ],
  ...over,
});

test("the implementors' report waits for 6 PM, goes once, to its channel", async () => {
  reports = [report()];
  assert.equal((await runEveningReport("implementors", at("17:30"))).skipped, "too_early");
  assert.equal(posts.length, 0);
  const r = await runEveningReport("implementors", at("18:10"));
  assert.equal(r.sent, true);
  assert.equal(posts[0].channel, "#implementors");
  assert.match(posts[0].text, /Daily flash consults · Mon, Dec 21/);
  assert.match(posts[0].text, /Oak Clinic\* · Sam Rivera: 3 consults · Sold 1 · Not sold 1 · NQ 1 · Push 0 · Close 33% · Down payments \$750\.00/);
  assert.equal((await runEveningReport("implementors", at("19:05"))).skipped, "already_sent");
  assert.equal(posts.length, 1);
});

test("someone on the schedule at a clinic with no report is named; nothing filed and nobody scheduled sends nothing", async () => {
  assert.equal((await runEveningReport("implementors", at("18:10"))).skipped, "nothing_today");
  shifts = [{ clinicId: "clinic-b", userId: "user-2", implementorId: null, label: "Jo", clinic: { name: "Elm Spa" }, implementor: null, user: { name: "Jo Park" } }];
  const t = await implementorDayText("2026-12-21");
  assert.match(t.text, /No flash reports filed today\./);
  assert.match(t.text, /No report yet: Jo Park \(Elm Spa\)/);
});

test("no channel set: nothing is posted and the run says why", async () => {
  settings = null;
  reports = [report()];
  const r = await runEveningReport("implementors", at("18:10"));
  assert.equal(r.skipped, "no_channel");
  assert.equal(posts.length, 0);
  assert.ok(audits.some((a) => a.action === "slack_report.implementors" && JSON.parse(String(a.metadata)).skipped === "no_channel"));
});

test("a test post goes now and doesn't count as the day's report", async () => {
  reports = [report()];
  const t = await runEveningReport("implementors", at("11:00"), { force: true, actorId: "admin-1", actorRole: "SUPER_ADMIN" });
  assert.equal(t.sent, true);
  assert.match(posts[0].text, /^_Test post from RevOS/);
  assert.equal((await runEveningReport("implementors", at("18:10"))).sent, true);
  assert.equal(posts.length, 2);
});

test("a patient's name never reaches the post", async () => {
  reports = [report({ consults: [{ status: "sold", downPaymentCents: 5000, method: "revos", rpaFiled: true, firstName: "Patricia", lastInitial: "Q" }] })];
  await runEveningReport("implementors", at("18:10"));
  assert.ok(!posts[0].text.includes("Patricia"));
});
