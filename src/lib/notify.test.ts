import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { notifyFailedPayment } from "./notify";
import { FAILED_PAYMENT_ALERT_ACTION, recordFailedCharge } from "./failed-charge";

// The failed-payment alert (#revos-support): a Slack webhook gets a Slack
// message, anything else the JSON event, and the receiver's answer is kept.
const payload = {
  customer: { id: "cust-1", name: "Pat Doe", email: "pat@example.com", phone: "5555550123" },
  clinic: { id: "clinic-1", name: "Frisco <North>" },
  amountCents: 26014,
  amount: "$260.14",
  error: "Insufficient funds",
  description: "Subscription (auto)",
  source: "Subscription (auto)",
};

const ENV = ["FAILED_PAYMENT_WEBHOOK_URL", "FAILED_PAYMENT_WEBHOOK_INCLUDE_PII", "NEXT_PUBLIC_APP_URL", "SLACK_BOT_TOKEN", "SLACK_ALERT_CHANNEL"] as const;
let saved: Record<string, string | undefined>;
let restorePrisma: () => void;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.NEXT_PUBLIC_APP_URL = "https://revosportal.com";
  restorePrisma = isolatePrisma();
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  mock.restoreAll();
  restorePrisma();
});

const reply = (status: number) => mock.method(globalThis, "fetch", async () => new Response("", { status }));
const sentBody = (f: ReturnType<typeof reply>) => JSON.parse(String(f.mock.calls[0].arguments[1]?.body));

test("a Slack webhook gets a Slack message with the clinic, amount, reason and a link, and no patient details", async () => {
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.slack.com/services/T0/B0/x";
  const f = reply(200);

  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack", status: 200, accepted: true });
  const body = sentBody(f);
  assert.deepEqual(Object.keys(body), ["text"]);
  assert.match(body.text, /Payment failed\* · Frisco &lt;North&gt;/);
  assert.match(body.text, /\$260\.14 · Subscription \(auto\)/);
  assert.match(body.text, /Reason: Insufficient funds/);
  assert.match(body.text, /<https:\/\/revosportal\.com\/clinic\/customers\/cust-1\|Open the patient in RevOS>/);
  assert.doesNotMatch(body.text, /Pat|pat@example|5555550123/);
});

test("with PII allowed, Slack gets the patient's name but never their email or phone", async () => {
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.slack.com/services/T0/B0/x";
  process.env.FAILED_PAYMENT_WEBHOOK_INCLUDE_PII = "true";
  const f = reply(200);

  await notifyFailedPayment(payload);
  const { text } = sentBody(f);
  assert.match(text, /Pat Doe/);
  assert.doesNotMatch(text, /pat@example|5555550123/);
});

test("any other URL keeps the JSON event (Zapier)", async () => {
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.zapier.com/hooks/catch/1/abc/";
  const f = reply(200);

  assert.deepEqual(await notifyFailedPayment(payload), { channel: "webhook", status: 200, accepted: true });
  const body = sentBody(f);
  assert.equal(body.event, "payment.failed");
  assert.equal(body.customer_id, "cust-1");
  assert.equal(body.customer_name, undefined);
});

test("a refused or unreachable alert is reported, not swallowed", async () => {
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.slack.com/services/T0/B0/x";
  mock.method(console, "error", () => {});
  reply(404);
  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack", status: 404, accepted: false });

  mock.method(globalThis, "fetch", async () => { throw new Error("timeout"); });
  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack", status: 0, accepted: false });
});

test("no URL set: nothing is sent", async () => {
  const f = reply(200);
  assert.equal(await notifyFailedPayment(payload), null);
  assert.equal(f.mock.callCount(), 0);
});

test("each failed payment records whether its alert was accepted", async () => {
  mock.method(prisma.charge, "create", async () => ({ id: "charge-9" }));
  mock.method(prisma.customer, "findUnique", async () => ({
    id: "cust-1", firstName: "Pat", lastName: "Doe", email: "pat@example.com", phone: "5555550123",
  }));
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-1", name: "Frisco" }));
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));
  const alertRows = () =>
    audit.mock.calls.map((c) => c.arguments[0]?.data).filter((d) => d?.action === FAILED_PAYMENT_ALERT_ACTION);
  const fail = () =>
    recordFailedCharge({ clinicId: "clinic-1", customerId: "cust-1", amountCents: 26014, reason: "Insufficient funds" });

  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.zapier.com/hooks/catch/1/abc/";
  mock.method(console, "error", () => {});
  reply(410);
  await fail();
  const refused = alertRows()[0]!;
  assert.equal(refused.targetType, "Charge");
  assert.equal(refused.targetId, "charge-9");
  assert.equal(refused.clinicId, "clinic-1");
  assert.deepEqual(JSON.parse(String(refused.metadata)), { sent: false, channel: "webhook", status: 410, accepted: false });

  delete process.env.FAILED_PAYMENT_WEBHOOK_URL;
  await fail();
  assert.deepEqual(JSON.parse(String(alertRows()[1]!.metadata)), { sent: false, skipped: "no_channel" });
});

const slackApi = (json: unknown, status = 200) =>
  mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } }));

test("a Slack bot token posts the alert to the channel with chat.postMessage, and wins over a webhook URL", async () => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token";
  process.env.SLACK_ALERT_CHANNEL = "#revos-support";
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.zapier.com/hooks/catch/1/abc/";
  const f = slackApi({ ok: true, ts: "1.2" });

  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack_bot", status: 200, accepted: true });
  assert.equal(f.mock.callCount(), 1);
  const [url, init] = f.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, "https://slack.com/api/chat.postMessage");
  assert.equal((init.headers as Record<string, string>).Authorization, "Bearer xoxb-test-token");
  const body = JSON.parse(String(init.body));
  assert.equal(body.channel, "#revos-support");
  assert.match(body.text, /Payment failed\* · Frisco &lt;North&gt;/);
  assert.doesNotMatch(String(init.body), /xoxb-test-token/, "the token is only in the header");
  assert.doesNotMatch(body.text, /Pat|pat@example|5555550123/);
});

test("Slack refusing a bot post (bot not in the channel) is recorded with Slack's reason, not as sent", async () => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token";
  process.env.SLACK_ALERT_CHANNEL = "#revos-support";
  slackApi({ ok: false, error: "not_in_channel" });
  mock.method(console, "error", () => {});

  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack_bot", status: 200, accepted: false, slackError: "not_in_channel" });
});

test("a bot token without a channel falls back to the webhook URL; neither means no alert", async () => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token";
  assert.equal(await notifyFailedPayment(payload), null);
  process.env.FAILED_PAYMENT_WEBHOOK_URL = "https://hooks.slack.com/services/T0/B0/x";
  const f = reply(200);
  assert.deepEqual(await notifyFailedPayment(payload), { channel: "slack", status: 200, accepted: true });
  assert.equal(String(f.mock.calls[0].arguments[0]), "https://hooks.slack.com/services/T0/B0/x");
});
