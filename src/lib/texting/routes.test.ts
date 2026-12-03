/**
 * Who can reach the texting routes, and what they accept. Same approach as
 * call-center/routes-security.test.ts: an isolated Prisma and a mocked session.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { VERBAL_SCRIPT_VERSION } from "../sms-program";
import { setTextingDeps } from "./send";
import { GET as settingsGET, PUT as settingsPUT } from "../../app/api/call-center/admin/texting/route";
import { POST as connectPOST } from "../../app/api/call-center/admin/texting/connect/route";
import { POST as testPOST } from "../../app/api/call-center/admin/texting/test/route";
import { GET as offersGET, POST as offersPOST } from "../../app/api/call-center/admin/texting/offers/route";
import { POST as textsPOST } from "../../app/api/call-center/[clinicId]/leads/[leadId]/texts/route";
import { POST as eventsPOST } from "../../app/api/call-center/events/route";
import { GET as cronGET } from "../../app/api/cron/sms-reminders/route";

const nextAuth = createRequire(import.meta.url)("next-auth/next");
const req = (body?: unknown, method = "POST", url = "http://localhost/api/test") =>
  new NextRequest(url, body === undefined ? { method: "GET" } : { method, body: JSON.stringify(body) });
const ctx = (p: Record<string, unknown>) => ({ params: Promise.resolve(p) }) as never;
const signIn = (role: string | null) =>
  mock.method(nextAuth, "getServerSession", async () => (role ? { user: { id: `u-${role}`, originalRole: role } } : null));

let restore: () => void;
let restoreDeps: () => void;
let db: MemoryDb;
beforeEach(() => {
  restore = isolatePrisma();
  db = memoryDb(["auditLog", "callCenterSettings", "smsMessage", "smsConsent", "clinic", "lead", "leadActivity", "callRules", "clinicPhoneNumber", "callCenterAccess"], {
    seed: {
      clinic: [{ id: "clinic-a", name: "Oak Clinic" }],
      lead: [{ id: "lead-1", clinicId: "clinic-a", phone: "2145550123" }],
      callCenterSettings: [{ id: "default" }],
    },
  });
  restoreDeps = setTextingDeps({ send: async () => ({ id: "msg-1" }) });
});
afterEach(() => {
  mock.restoreAll();
  restoreDeps();
  restore();
});

test("the texting settings, connect, test and offers routes are super admin only", async () => {
  for (const [role, status] of [
    [null, 401],
    ["CALL_AGENT", 403],
    ["CLINIC_ADMIN", 403],
  ] as const) {
    signIn(role);
    for (const res of [
      await settingsGET(),
      await settingsPUT(req({ smsEnabled: true }, "PUT")),
      await connectPOST(req({})),
      await testPOST(req({ phone: "2145550123" })),
      await offersGET(),
      await offersPOST(req({ body: "x", confirm: "SEND" })),
    ]) {
      assert.equal(res.status, status, String(role));
    }
  }
  assert.equal(db.rows("smsMessage").length, 0);
  assert.equal(db.tables.callCenterSettings[0].smsEnabled, false);
});

test("texting can't be turned on without a number, and the HELP reply is checked", async () => {
  signIn("SUPER_ADMIN");
  const on = await settingsPUT(req({ smsEnabled: true }, "PUT"));
  assert.equal(on.status, 409);
  assert.equal(db.tables.callCenterSettings[0].smsEnabled, false);
  assert.equal((await settingsPUT(req({ smsFromNumber: "555" }, "PUT"))).status, 400);
  const ok = await settingsPUT(req({ smsFromNumber: "(214) 555-0100", smsEnabled: true }, "PUT"));
  assert.equal(ok.status, 200);
  assert.deepEqual([db.tables.callCenterSettings[0].smsFromNumber, db.tables.callCenterSettings[0].smsEnabled], ["+12145550100", true]);
  assert.equal((await settingsPUT(req({ smsHelpText: "Call us anytime!" }, "PUT"))).status, 400);
  assert.equal((await settingsPUT(req({ smsHelpText: "Premier Wellness: Help: call (214) 555-0100. Reply STOP to opt out." }, "PUT"))).status, 200);
  // Turning texting off turns offers off too.
  await settingsPUT(req({ marketingEnabled: true }, "PUT"));
  assert.equal(db.tables.callCenterSettings[0].marketingEnabled, true);
  await settingsPUT(req({ smsEnabled: false }, "PUT"));
  assert.deepEqual([db.tables.callCenterSettings[0].smsEnabled, db.tables.callCenterSettings[0].marketingEnabled], [false, false]);
  const updates = db.rows("auditLog", { action: "sms_settings.update" });
  assert.ok(updates.length >= 4);
  assert.ok(!updates.some((u) => String(u.metadata).includes("Help: call")), "no message text in the audit log");
});

test("offers need SEND typed, and a test text is recorded", async () => {
  signIn("SUPER_ADMIN");
  assert.equal((await offersPOST(req({ body: "Premier Wellness: Hi. Reply STOP to opt out.", confirm: "send" }))).status, 400);
  const off = await offersPOST(req({ body: "Premier Wellness: Hi. Reply STOP to opt out.", confirm: "SEND" }));
  assert.equal(off.status, 409);
  assert.equal(db.rows("auditLog", { action: "sms.offer_refused" }).length, 1);
  const t = await testPOST(req({ phone: "(214) 555-0123" }));
  assert.equal(t.status, 200);
  assert.equal((await t.json()).data.status, "skipped"); // texting is off
  const a = db.rows("auditLog", { action: "sms.test_sent" });
  assert.equal(JSON.parse(String(a[0].metadata)).skipReason, "texting_off");
  assert.equal((await testPOST(req({ phone: "12" }))).status, 400);
});

test("the desk's agreed-to-texts route: call-center users on that clinic, current script only", async () => {
  const route = (body: unknown, p: Record<string, unknown> = { clinicId: "clinic-a", leadId: "lead-1" }) =>
    textsPOST(req(body), ctx(p)) as Promise<Response>;
  const body = { agreed: true, scriptVersion: VERBAL_SCRIPT_VERSION };
  signIn(null);
  assert.equal((await route(body)).status, 401);
  signIn("CLINIC_ADMIN");
  assert.equal((await route(body)).status, 403);
  signIn("CALL_AGENT"); // not given this clinic
  assert.equal((await route(body)).status, 404);
  signIn("SUPER_ADMIN");
  assert.equal((await route({ ...body, scriptVersion: "old" })).status, 409);
  assert.equal((await route({ agreed: false, scriptVersion: VERBAL_SCRIPT_VERSION })).status, 400);
  assert.equal((await route(body, { clinicId: "clinic-a", leadId: "nope" })).status, 404);
  const ok = await route(body);
  assert.equal(ok.status, 200);
  assert.match((await ok.json()).data.message, /^Texts on\./);
  assert.deepEqual(
    db.tables.smsConsent.map((c) => [c.phone, c.appointments, c.marketing, c.source]),
    [["2145550123", true, false, "desk:verbal"]],
  );
  assert.equal(db.rows("auditLog", { action: "sms_consent.opt_in" }).length, 1);
});

test("texting UI events are whitelisted, with codes only", async () => {
  signIn("CALL_AGENT");
  const post = (b: unknown) => eventsPOST(req(b));
  assert.equal((await post({ action: "ui.desk.texts_script_open", clinicId: "clinic-a", from: "book" })).status, 200);
  assert.equal((await post({ action: "ui.desk.texts_consent_toggle", from: "update", checked: true })).status, 200);
  assert.equal((await post({ action: "ui.texting.error", reason: "connect_failed" })).status, 200);
  assert.equal((await post({ action: "ui.texting.error", reason: "Some message with spaces" })).status, 400);
  assert.equal((await post({ action: "ui.desk.texts_script_open", from: "elsewhere" })).status, 400);
  assert.equal((await post({ action: "sms.sent" })).status, 400);
  const rows = db.rows("auditLog");
  assert.deepEqual(
    rows.map((r) => [r.action, JSON.parse(String(r.metadata))]),
    [
      ["ui.desk.texts_script_open", { day: null, from: "book" }],
      ["ui.desk.texts_consent_toggle", { day: null, from: "update", checked: true }],
      ["ui.texting.error", { day: null, reason: "connect_failed" }],
    ],
  );
});

test("the reminders cron needs CRON_SECRET", async () => {
  const prev = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  assert.equal((await cronGET(new Request("http://localhost/api/cron/sms-reminders"))).status, 503);
  process.env.CRON_SECRET = "s3cret";
  assert.equal((await cronGET(new Request("http://localhost/api/cron/sms-reminders", { headers: { authorization: "Bearer nope" } }))).status, 401);
  const ok = await cronGET(new Request("http://localhost/api/cron/sms-reminders", { headers: { authorization: "Bearer s3cret" } }));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).texting, "off");
  if (prev === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = prev;
});
