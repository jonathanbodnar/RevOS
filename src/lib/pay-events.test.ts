import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { POST as eventsPOST } from "../app/api/public/events/route";

// Pay-page telemetry through the open events route: only the listed shapes,
// stored against the checkout session, never the link's token.
const event = (body: unknown) =>
  eventsPOST(new Request("http://localhost/api/public/events", { method: "POST", body: JSON.stringify(body) }));

let restorePrisma: () => void;
let rows: Record<string, unknown>[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  rows = [];
  mock.method(prisma.auditLog, "create", async (args: { data: Record<string, unknown> }) => {
    rows.push(args.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const session = "cmb4x2k9q0001abcd1234efgh";

test("pay-page events are recorded against the checkout session", async () => {
  assert.equal((await event({ action: "ui.pay.submit", session, mode: "master" })).status, 204);
  assert.equal(
    (await event({ action: "ui.pay.result", session, mode: "master", ok: false, reason: "server", status: 402 })).status,
    204,
  );
  assert.equal(
    (await event({ action: "ui.pay_master.toggle", session, control: "subscription_350", on: true })).status,
    204,
  );

  assert.deepEqual(rows.map((r) => r.action), ["ui.pay.submit", "ui.pay.result", "ui.pay_master.toggle"]);
  for (const r of rows) {
    assert.equal(r.actorRole, "PUBLIC");
    assert.equal(r.targetType, "CheckoutSession");
    assert.equal(r.targetId, session);
  }
  assert.deepEqual(JSON.parse(String(rows[1].metadata)), { mode: "master", ok: false, reason: "server", status: 402 });
  assert.deepEqual(JSON.parse(String(rows[2].metadata)), { control: "subscription_350", on: true });
});

test("anything off the list is refused and nothing is written", async () => {
  const bad = [
    { action: "ui.pay.submit", session: "../../etc", mode: "master" },
    { action: "ui.pay.submit", session, mode: "free" },
    { action: "ui.pay.result", session, mode: "master", ok: false, reason: "Card 4242 declined" },
    { action: "ui.pay_master.toggle", session, control: "subscription_999", on: true },
    { action: "ui.pay.view", session },
  ];
  for (const body of bad) assert.equal((await event(body)).status, 400, JSON.stringify(body));
  assert.equal(rows.length, 0);
});

test("the existing public-page events still have no target", async () => {
  assert.equal((await event({ action: "ui.public_page.link_open", from: "privacy", to: "terms" })).status, 204);
  assert.equal(rows[0].targetType, null);
  assert.equal(rows[0].targetId, null);
});

test("the home page's links are recorded like the other public pages'", async () => {
  for (const to of ["text_reminders", "sign_in", "revos_platform", "phone", "email", "services", "how_it_works", "clinics", "contact"]) {
    assert.equal((await event({ action: "ui.public_page.link_open", from: "home", to })).status, 204, to);
  }
  assert.equal((await event({ action: "ui.public_page.link_open", from: "privacy", to: "home" })).status, 204);
  assert.equal((await event({ action: "ui.public_page.link_open", from: "home", to: "elsewhere" })).status, 400);
  assert.equal(rows.length, 10);
});

test("the recurring-billing box's resubmit and the save-card page's submit and outcome are recorded", async () => {
  assert.equal((await event({ action: "ui.pay.recurring_auth.resubmit", session, mode: "save_card" })).status, 204);
  assert.equal((await event({ action: "ui.save_card.submit", session })).status, 204);
  assert.equal((await event({ action: "ui.save_card.result", session, ok: false, reason: "recurring_auth", status: 400 })).status, 204);
  assert.equal((await event({ action: "ui.save_card.result", session, ok: true })).status, 204);
  assert.equal((await event({ action: "ui.save_card.result", session, ok: false, reason: "made_up" })).status, 400);
  assert.deepEqual(rows.map((r) => r.action), ["ui.pay.recurring_auth.resubmit", "ui.save_card.submit", "ui.save_card.result", "ui.save_card.result"]);
  assert.equal(rows[0].targetId, session);
});
