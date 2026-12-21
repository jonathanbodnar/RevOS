import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { resetRateLimits } from "../call-center/connect-link";
import { PUT as save } from "../../app/api/public/flash/[token]/report/route";
import { POST as submit } from "../../app/api/public/flash/[token]/report/submit/route";
import { hashFlashToken } from "./flash-link";

// An implementor's public flash link: only a live link, only their clinics,
// only today or yesterday. Made-up ids.

const TOKEN = "A".repeat(43);
let restorePrisma: () => void;
let active: boolean;
let userActive: boolean;

beforeEach(() => {
  restorePrisma = isolatePrisma();
  resetRateLimits();
  active = true;
  userActive = true;
  mock.method(prisma.implementor, "findUnique", async ({ where }: { where: { flashLinkHash?: string; id?: string } }) => {
    if (where.flashLinkHash) return where.flashLinkHash === hashFlashToken(TOKEN) ? { id: "imp-1", name: "Sam Rivera", isActive: active } : null;
    return { id: "imp-1", name: "Sam Rivera", isActive: true, defaultClinicId: "oak", workDays: [0, 1, 2, 3, 4, 5, 6], defaultClinic: { name: "Oak Clinic" }, users: [{ id: "u-1" }] };
  });
  mock.method(prisma.implementor, "update", async () => ({}));
  mock.method(prisma.user, "findMany", async () => [{ id: "u-1", name: "Sam Rivera", email: "sam@example.com", isActive: userActive }]);
  mock.method(prisma.implementor, "updateMany", async () => ({ count: 1 }));
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.teamShift, "findMany", async () => []);
  mock.method(prisma.flashAccess, "findMany", async () => []);
  mock.method(prisma.clinic, "findMany", async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.includes("oak") ? [{ id: "oak", name: "Oak Clinic", state: "TX" }] : [],
  );
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => ({ state: "TX" }));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const body = (day: string) => JSON.stringify({ day, rows: [], notes: null });
const req = (clinic: string, day: string) => new Request(`http://localhost/api/public/flash/${TOKEN}/report?clinic=${clinic}`, { method: "PUT", body: body(day) });
const ctx = (token = TOKEN) => ({ params: Promise.resolve({ token }) });
const todayCentral = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

test("a made-up, turned-off or inactive implementor's link gets the 'no longer works' answer", async () => {
  assert.equal((await save(req("oak", todayCentral()), ctx("B".repeat(43)))).status, 404);
  assert.equal((await save(req("oak", todayCentral()), ctx("short"))).status, 404);
  active = false;
  assert.equal((await save(req("oak", todayCentral()), ctx())).status, 404);
});

test("turning off the implementor's login turns their link off too", async () => {
  userActive = false;
  assert.equal((await save(req("oak", todayCentral()), ctx())).status, 404);
});

test("only the implementor's clinics, and only today or yesterday", async () => {
  const other = await save(req("elm", todayCentral()), ctx());
  assert.equal(other.status, 404);
  assert.match((await other.json()).error, /isn't on your schedule/);
  const old = await submit(new Request(`http://localhost/x?clinic=oak`, { method: "POST", body: body("2026-01-05") }), ctx());
  assert.equal(old.status, 400);
  assert.match((await old.json()).error, /today's report/);
});
