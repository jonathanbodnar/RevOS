import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { fortis, FortisError } from "./fortis";
import { payments, PaymentError } from "./payments";

// How Fortis's answers are read: approved, declined, refused, setup problems,
// and the cases where the card may or may not have been charged (never a
// decline). Fortis itself is mocked.

const VAULT = "31efa3732483237895c9a23d";
const sale = (over: Record<string, unknown> = {}) => ({
  id: "11e95f8ec39de8fbdb0a4f1a", status_code: 101, reason_code_id: 1000, transaction_amount: 26014, payment_method: "cc", ...over,
});
const charge = (kind: "renewal" | "first" = "renewal") =>
  payments.charge({ accountVaultId: VAULT, amount: 26014, description: "[Frisco] renewal", kind, reference: "att-1" });

// No card here has a dispute (that's the last test).
const noDisputes = () => {
  mock.method(payments, "vaultBlocked", async () => false);
  mock.method(payments, "transactionCardBlocked", async () => null);
  mock.method(payments, "refusedBlocked", async () => {});
};
beforeEach(() => {
  mock.method(console, "warn", () => {});
  noDisputes();
});
afterEach(() => mock.restoreAll());

test("approved: the renewal goes out with M103 / recurring and our reference", async () => {
  const send = mock.method(fortis, "saleByToken", async () => sale());
  const r = await charge();
  assert.equal(r.data.status, "paid");
  const body = send.mock.calls[0].arguments[0] as Record<string, unknown>;
  assert.equal(body.initiation_type, "M103");
  assert.equal(body.recurring_flag, "yes");
  assert.equal(body.transaction_api_id, "rev-att-1");
  assert.equal(body.token_id, VAULT);
  assert.equal(body.installment_counter, 2, "Fortis requires the series number with recurring_flag yes");
});

test("first payments, installments and one-offs carry what Fortis requires for their flags", async () => {
  const send = mock.method(fortis, "saleByToken", async () => sale());
  const go = (kind: Parameters<typeof payments.charge>[0]["kind"], series?: { number: number; total?: number }) =>
    payments.charge({ accountVaultId: VAULT, amount: 100, description: "x", kind, series });
  await go("first");
  await go("installment", { number: 2, total: 3 });
  await go("one_off");
  await go("customer_once");
  const bodies = send.mock.calls.map((c) => c.arguments[0] as Record<string, unknown>);
  assert.deepEqual([bodies[0].initiation_type, bodies[0].recurring_flag, bodies[0].installment_counter], ["C103", "yes", 1]);
  assert.deepEqual([bodies[1].initiation_type, bodies[1].recurring_flag, bodies[1].installment_counter, bodies[1].installment_total], ["M104", "installment", 2, 3]);
  assert.equal(bodies[2].installment_counter, undefined);
  assert.equal(bodies[3].installment_counter, undefined);
});

test("a 422 on the flagged sale (a field Fortis wants) is sent once more without the flags", async () => {
  let n = 0;
  const send = mock.method(fortis, "saleByToken", async () => {
    if (n++ === 0) throw new FortisError("Data Validation Failed.", 422);
    return sale();
  });
  await charge();
  assert.equal(send.mock.callCount(), 2);
  assert.equal((send.mock.calls[1].arguments[0] as Record<string, unknown>).recurring_flag, undefined);
});

test("declined (301) is a decline; 1801 'duplicate' is unknown (an earlier identical charge went through)", async () => {
  mock.method(fortis, "saleByToken", async () => sale({ status_code: 301, reason_code_id: 1616, verbiage: "NSF" }));
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "declined" && /NSF/.test(e.message));
  mock.restoreAll();
  noDisputes();
  mock.method(fortis, "saleByToken", async () => sale({ status_code: 301, reason_code_id: 1801 }));
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "unknown");
});

test("an unexpected result code is unknown, never a decline", async () => {
  mock.method(fortis, "saleByToken", async () => sale({ status_code: 101, reason_code_id: 1234 }));
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "unknown");
});

test("a partial approval is voided and reported as unknown (not paid)", async () => {
  mock.method(fortis, "saleByToken", async () => sale({ reason_code_id: 1201, auth_amount: 10000 }));
  const voids = mock.method(fortis, "void", async () => ({ id: "x", reason_code_id: 1200 }));
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "unknown" && /part of the amount/.test(e.message));
  assert.equal(voids.mock.callCount(), 1);
});

test("no answer: looked up by its reference; found approved → success, not found → unknown with the reference", async () => {
  mock.method(fortis, "saleByToken", async () => { throw new FortisError("Fortis didn't answer in time.", 0); });
  const find = mock.method(fortis, "findByApiId", async () => sale({ id: "11e95f8ec39de8fbdb0a4f1f" }));
  const r = await charge();
  assert.equal(r.data.id, "11e95f8ec39de8fbdb0a4f1f");
  assert.equal(find.mock.calls[0].arguments[0], "rev-att-1");

  mock.restoreAll();

  noDisputes();
  mock.method(fortis, "saleByToken", async () => { throw new FortisError("Bad gateway", 502); });
  mock.method(fortis, "findByApiId", async () => null);
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "unknown" && e.reference === "att-1");
});

test("Fortis refusing the stored-credential flags (412) is sent once more without them", async () => {
  let n = 0;
  const send = mock.method(fortis, "saleByToken", async () => {
    if (n++ === 0) throw new FortisError("\"initiation_type\" is not allowed", 412);
    return sale();
  });
  await charge();
  assert.equal(send.mock.callCount(), 2);
  assert.equal((send.mock.calls[1].arguments[0] as Record<string, unknown>).initiation_type, undefined);
});

test("refused (4xx) is 'rejected'; credentials and throttling are 'config'", async () => {
  mock.method(fortis, "saleByToken", async () => { throw new FortisError("Token not found", 404); });
  await assert.rejects(charge(), (e: PaymentError) => e.kind === "rejected");
  for (const status of [401, 403, 406, 429]) {
    mock.restoreAll();
    noDisputes();
    mock.method(fortis, "saleByToken", async () => { throw new FortisError("nope", status); });
    await assert.rejects(charge(), (e: PaymentError) => e.kind === "config", String(status));
  }
});

test("a card read back from Fortis must be an active card in our location; public pages need a fresh one", async () => {
  const prev = process.env.FORTIS_LOCATION_ID;
  process.env.FORTIS_LOCATION_ID = "11ef69fdc684ae30b436c55b";
  const tok = (over: Record<string, unknown> = {}) => ({ id: VAULT, payment_method: "cc", last_four: "4242", exp_date: "0428", active: 1, location_id: "11ef69fdc684ae30b436c55b", created_ts: Math.floor(Date.now() / 1000), ...over });
  try {
    mock.method(fortis, "getToken", async () => tok());
    assert.equal((await payments.vaultedCard(VAULT, { fresh: true })).expYear, "2028");
    for (const bad of [{ location_id: "11ef69fdc684ae30b436c55c" }, { payment_method: "ach" }, { active: 0 }, { created_ts: Math.floor(Date.now() / 1000) - 5 * 3600 }]) {
      mock.restoreAll();
      noDisputes();
      mock.method(fortis, "getToken", async () => tok(bad));
      await assert.rejects(payments.vaultedCard(VAULT, { fresh: true }), (e: PaymentError) => e.kind === "rejected", JSON.stringify(bad));
    }
    await assert.rejects(payments.vaultedCard("not-an-id"), (e: PaymentError) => e.kind === "rejected");
  } finally {
    if (prev === undefined) delete process.env.FORTIS_LOCATION_ID;
    else process.env.FORTIS_LOCATION_ID = prev;
  }
});

test("a refund is only 'done' when Fortis's answer says refunded", async () => {
  mock.method(fortis, "refund", async () => ({ id: "11e95f8ec39de8fbdb0a4f20", status_code: 111, reason_code_id: 1000 }));
  assert.equal((await payments.refund("11e95f8ec39de8fbdb0a4f1a", 1000)).data.refundedAmount, 1000);
  mock.restoreAll();
  noDisputes();
  mock.method(fortis, "refund", async () => ({ id: "x", status_code: 301, reason_code_id: 1500 }));
  await assert.rejects(payments.refund("11e95f8ec39de8fbdb0a4f1a", 1000), (e: PaymentError) => e.kind === "unknown");
});

test("a card with a dispute is never charged: refused before Fortis is called", async () => {
  mock.method(payments, "vaultBlocked", async () => true);
  const send = mock.method(fortis, "saleByToken", async () => sale());
  const hold = mock.method(fortis, "authOnlyByToken", async () => sale());
  await assert.rejects(charge(), (e: unknown) => e instanceof PaymentError && e.kind === "rejected" && /dispute with the bank/.test(e.message));
  const refused = mock.method(payments, "refusedBlocked", async () => {});
  await assert.rejects(payments.authHold({ accountVaultId: VAULT, amount: 100, description: "x" }), /dispute with the bank/);
  assert.equal(refused.mock.calls[0].arguments[0], "payments.auth_hold");
  assert.equal(send.mock.callCount(), 0);
  assert.equal(hold.mock.callCount(), 0);
});

test("capturing a hold on a card with a dispute is refused before Fortis is called, and recorded", async () => {
  mock.method(payments, "transactionCardBlocked", async () => "pm-hold");
  const refused = mock.method(payments, "refusedBlocked", async () => {});
  const complete = mock.method(fortis, "authComplete", async () => sale());
  await assert.rejects(payments.capture("11e95f8ec39de8fbdb0a4f1a", 100), (e: unknown) => e instanceof PaymentError && e.kind === "rejected" && /dispute with the bank/.test(e.message));
  assert.equal(complete.mock.callCount(), 0);
  assert.deepEqual(refused.mock.calls[0].arguments, ["payments.capture", { paymentMethodId: "pm-hold" }]);
});
