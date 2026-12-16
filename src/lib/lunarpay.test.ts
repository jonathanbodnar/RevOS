import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

// LunarPay's client never waits forever: every call carries an abort signal,
// and one that doesn't answer in time fails with status 0 (no answer). The
// key is made up; fetch is mocked, so nothing leaves the machine.

afterEach(() => mock.restoreAll());

test("a LunarPay call that never answers fails after the timeout with status 0", async () => {
  // Set before the client loads: it reads the key once.
  process.env.LUNARPAY_SECRET_KEY = "lp_sk_test_made_up";
  const { lunarpay, LunarPayError } = await import("./lunarpay");
  mock.method(console, "error", () => {});
  let signal: AbortSignal | null | undefined;
  mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal;
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });

  await assert.rejects(lunarpay.getCharge("9001"), (e: unknown) => e instanceof LunarPayError && e.status === 0 && /in time/.test(e.message));
  assert.ok(signal instanceof AbortSignal, "every call carries an abort signal");
});
