import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { POST as rescheduleSubscription } from "../app/api/clinic/subscriptions/[id]/reschedule/route";
import { POST as reschedulePlan } from "../app/api/clinic/schedules/[id]/reschedule/route";

// Rescheduling a subscription or plan RevOS doesn't bill (from before Dec
// 2026, never moved to RevOS billing) is refused, changes nothing, and is
// recorded like swap-card's refusal. The real handlers run; the session and
// database are mocked. Made-up ids.
const nextAuth = createRequire(import.meta.url)("next-auth/next");
const superAdmin = { user: { id: "u-admin", originalRole: "SUPER_ADMIN", effectiveClinicId: "clinic-1" } };
const future = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

let restorePrisma: () => void;
let audit: ReturnType<typeof mock.method>;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audit = mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(nextAuth, "getServerSession", async () => superAdmin);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const auditRows = () => audit.mock.calls.map((c) => (c.arguments[0] as { data: Record<string, unknown> }).data);

test("a subscription RevOS doesn't bill can't be rescheduled; the refusal is recorded", async () => {
  for (const processor of ["lunarpay", "moving"]) {
    audit.mock.resetCalls();
    mock.method(prisma.subscription, "findFirst", async () => ({ id: "sub-1", clinicId: "clinic-1", status: "active", processor, nextPaymentOn: null }));
    const update = mock.method(prisma.subscription, "update", async () => ({}));
    const res = (await rescheduleSubscription(
      new Request("http://localhost/api/clinic/subscriptions/sub-1/reschedule", { method: "POST", body: JSON.stringify({ nextPaymentOn: future }) }),
      { params: Promise.resolve({ id: "sub-1" }) },
    ))!;
    assert.equal(res.status, 409, processor);
    assert.match((await res.json()).error, /doesn't bill this subscription/);
    assert.equal(update.mock.callCount(), 0);
    const [row] = auditRows();
    assert.equal(row.action, "subscription.reschedule.failed");
    assert.equal(row.targetId, "sub-1");
    assert.equal(row.clinicId, "clinic-1");
    assert.deepEqual(JSON.parse(String(row.metadata)), { stage: "not_billed_by_revos", processor });
  }
});

test("a plan RevOS doesn't bill can't be rescheduled (even with no card); the refusal is recorded", async () => {
  mock.method(prisma.paymentSchedule, "findFirst", async () => ({ id: "plan-1", clinicId: "clinic-1", status: "active", processor: "lunarpay", paymentMethodId: null, paymentsJson: "[]" }));
  const update = mock.method(prisma.paymentSchedule, "update", async () => ({}));
  const res = (await reschedulePlan(
    new Request("http://localhost/api/clinic/schedules/plan-1/reschedule", { method: "POST", body: JSON.stringify({ payments: [{ amount: 10439, date: future }] }) }),
    { params: Promise.resolve({ id: "plan-1" }) },
  ))!;
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /doesn't bill this plan/);
  assert.equal(update.mock.callCount(), 0);
  const [row] = auditRows();
  assert.equal(row.action, "installment_schedule.reschedule.failed");
  assert.equal(row.targetType, "PaymentSchedule");
  assert.deepEqual(JSON.parse(String(row.metadata)), { stage: "not_billed_by_revos", processor: "lunarpay" });
});
