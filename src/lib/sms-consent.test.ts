import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { usMobile } from "./phone";
import { checkConsent, consentRecord } from "./sms-consent";
import { APPOINTMENT_DISCLOSURE, BRAND, DISCLOSURE_VERSION, MARKETING_DISCLOSURE } from "./sms-program";
import { POST as consentPOST } from "../app/api/public/sms-consent/route";
import { POST as eventsPOST } from "../app/api/public/events/route";

let restorePrisma: () => void;
let rows: { action: string; targetId?: string | null; metadata?: string | null }[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  rows = [];
  mock.method(prisma.auditLog, "create", async (args: { data: (typeof rows)[number] }) => {
    rows.push(args.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

let ipSeq = 0;
const post = (url: string, body: unknown, ip = `10.0.0.${++ipSeq}`) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip, "user-agent": "test-agent" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const consent = (body: unknown, ip?: string) => consentPOST(post("http://localhost/api/public/sms-consent", body, ip));
const event = (body: unknown) => eventsPOST(post("http://localhost/api/public/events", body));
const valid = { firstName: "Pat", lastName: "Doe", phone: "(214) 555-0123", appointments: true, marketing: false, disclosureVersion: DISCLOSURE_VERSION };

test("both opt-in boxes carry everything carriers check for", () => {
  const common = [BRAND, "at the number provided", "Msg & data rates may apply", "HELP", "STOP", "not a condition of purchase", "Privacy Policy", "Terms"];
  for (const part of [...common, "appointment", "Message frequency varies"]) assert.ok(APPOINTMENT_DISCLOSURE.includes(part), part);
  // Marketing needs prior express written consent: say it's automated marketing and how often.
  for (const part of [...common, "recurring automated marketing texts", "Up to 4 msgs/month"]) assert.ok(MARKETING_DISCLOSURE.includes(part), part);
  assert.ok(!APPOINTMENT_DISCLOSURE.includes("marketing"));
});

test("only real US mobile numbers are accepted", () => {
  assert.equal(usMobile("(214) 555-0123"), "2145550123");
  assert.equal(usMobile("+1 214-555-0123"), "2145550123");
  for (const bad of ["", "555-0123", "(014) 555-0123", "(214) 155-0123", "not a number"]) assert.equal(usMobile(bad), null, bad);
});

test("a submission is checked for names, number, page version and the bot trap", () => {
  assert.deepEqual(checkConsent(valid), { ok: true, phone: "2145550123", input: valid });
  assert.deepEqual(checkConsent({ ...valid, firstName: "  " }), { ok: false, reason: "invalid" });
  assert.deepEqual(checkConsent({ ...valid, appointments: "yes" }), { ok: false, reason: "invalid" });
  assert.deepEqual(checkConsent({ ...valid, marketing: undefined }), { ok: false, reason: "invalid" });
  assert.deepEqual(checkConsent({ ...valid, phone: "12345" }), { ok: false, reason: "invalid_phone" });
  assert.deepEqual(checkConsent({ ...valid, disclosureVersion: "old" }), { ok: false, reason: "stale_page" });
  assert.deepEqual(checkConsent({ ...valid, website: "http://spam" }), { ok: false, reason: "bot" });
  assert.deepEqual(checkConsent(null), { ok: false, reason: "invalid" });
});

test("the consent record keeps the exact wording, number, IP and browser", () => {
  const c = checkConsent(valid);
  assert.ok(c.ok);
  const row = consentRecord(c, "1.2.3.4", "test-agent");
  assert.equal(row.action, "sms_consent.opt_in");
  assert.equal(row.targetId, "2145550123");
  const meta = JSON.parse(row.metadata);
  assert.deepEqual(meta.disclosures, { appointments: APPOINTMENT_DISCLOSURE, marketing: MARKETING_DISCLOSURE });
  assert.equal(meta.appointments, true);
  assert.equal(meta.marketing, false);
  assert.equal(meta.disclosureVersion, DISCLOSURE_VERSION);
  assert.equal(meta.ip, "1.2.3.4");
  assert.equal(meta.userAgent, "test-agent");
  assert.equal(meta.source, "web:/text-reminders");
});

test("every combination of the two boxes is saved, each as its own record", async () => {
  const yes = await consent(valid);
  assert.equal(yes.status, 200);
  assert.deepEqual(await yes.json(), { ok: true, appointments: true, marketing: false, phone: "(214) 555-0123" });
  assert.equal((await consent({ ...valid, appointments: false, marketing: true })).status, 200);
  assert.equal((await consent({ ...valid, marketing: true })).status, 200);
  assert.equal((await consent({ ...valid, appointments: false })).status, 200);
  assert.deepEqual(
    rows.map((r) => [r.action, JSON.parse(r.metadata ?? "{}").appointments, JSON.parse(r.metadata ?? "{}").marketing]),
    [
      ["sms_consent.opt_in", true, false],
      ["sms_consent.opt_in", false, true],
      ["sms_consent.opt_in", true, true],
      ["sms_consent.declined", false, false],
    ],
  );
  assert.ok(rows.every((r) => r.targetId === "2145550123"));
});

test("bad submissions save no consent and say why", async () => {
  assert.equal((await consent({ ...valid, phone: "555" })).status, 400);
  assert.equal((await consent({ ...valid, lastName: "" })).status, 400);
  assert.equal((await consent({ ...valid, disclosureVersion: "old" })).status, 409);
  assert.equal((await consent("{not json")).status, 400);
  // A filled bot trap looks like success but records nothing.
  const bot = await consent({ ...valid, website: "x" });
  assert.equal(bot.status, 200);
  assert.ok(rows.every((r) => !r.action.startsWith("sms_consent.")));
  assert.deepEqual(
    rows.map((r) => JSON.parse(r.metadata ?? "{}").reason),
    ["invalid_phone", "invalid", "stale_page", "invalid", "bot"],
  );
});

test("one IP gets five submissions per 10 minutes and the refusal is logged once", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await consent(valid, "203.0.113.9")).status, 200);
  assert.equal((await consent(valid, "203.0.113.9")).status, 429);
  assert.equal((await consent(valid, "203.0.113.9")).status, 429);
  assert.equal(rows.filter((r) => r.action === "ui.text_reminders.rejected").length, 1);
  assert.equal((await consent(valid, "203.0.113.10")).status, 200);
});

test("a consent that fails to save is reported as a failure", async () => {
  mock.method(prisma.auditLog, "create", async () => {
    throw new Error("db down");
  });
  const err = mock.method(console, "error", () => {});
  assert.equal((await consent(valid)).status, 500);
  assert.equal(err.mock.callCount(), 1);
});

test("the public event endpoint records only the known events, with only their fields", async () => {
  assert.equal((await event({ action: "ui.text_reminders.consent_toggle", box: "marketing", checked: true, extra: "dropped" })).status, 204);
  assert.equal((await event({ action: "ui.public_page.link_open", from: "login", to: "privacy" })).status, 204);
  assert.equal((await event({ action: "ui.text_reminders.error", reason: "invalid_phone" })).status, 204);
  assert.deepEqual(
    rows.map((r) => [r.action, JSON.parse(r.metadata ?? "{}")]),
    [
      ["ui.text_reminders.consent_toggle", { box: "marketing", checked: true }],
      ["ui.public_page.link_open", { from: "login", to: "privacy" }],
      ["ui.text_reminders.error", { reason: "invalid_phone" }],
    ],
  );
  for (const bad of [{ action: "sms_consent.opt_in" }, { action: "ui.text_reminders.consent_toggle", checked: true }, { action: "ui.text_reminders.error", reason: "other" }, { action: "ui.public_page.link_open", from: "x", to: "privacy" }]) {
    assert.equal((await event(bad)).status, 400);
  }
  assert.equal((await event("not json")).status, 400);
  assert.equal(rows.length, 3);
});
