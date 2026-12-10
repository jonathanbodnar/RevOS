import assert from "node:assert/strict";
import test from "node:test";
import { isUsableDefault, unassignedWhere } from "./default-provider";

test("only an active provider at the same clinic can be the default", () => {
  const amber = { role: "PROVIDER", isActive: true, clinicId: "clinic-a" };
  assert.equal(isUsableDefault(amber, "clinic-a"), true);
  assert.equal(isUsableDefault(amber, "clinic-b"), false, "another clinic's provider");
  assert.equal(isUsableDefault({ ...amber, isActive: false }, "clinic-a"), false, "deactivated");
  assert.equal(isUsableDefault({ ...amber, role: "CLINIC_ADMIN" }, "clinic-a"), false, "not a provider");
  assert.equal(isUsableDefault({ ...amber, clinicId: null }, "clinic-a"), false, "no clinic");
});

test("a provider who also works at a clinic can be its default; an admin membership can't", () => {
  const amber = { role: "PROVIDER", isActive: true, clinicId: "clinic-a" };
  assert.equal(isUsableDefault({ ...amber, clinicMemberships: [{ clinicId: "clinic-b", role: "PROVIDER" }] }, "clinic-b"), true);
  // A clinic admin at home who is a provider at clinic B.
  const ops = { role: "CLINIC_ADMIN", isActive: true, clinicId: "clinic-a", clinicMemberships: [{ clinicId: "clinic-b", role: "PROVIDER" }] };
  assert.equal(isUsableDefault(ops, "clinic-b"), true);
  assert.equal(isUsableDefault(ops, "clinic-a"), false, "an admin at home");
  assert.equal(isUsableDefault({ ...amber, clinicMemberships: [{ clinicId: "clinic-b", role: "CLINIC_ADMIN" }] }, "clinic-b"), false, "an admin there");
  assert.equal(isUsableDefault({ ...amber, clinicMemberships: [{ clinicId: "clinic-c", role: "PROVIDER" }] }, "clinic-b"), false, "another clinic's membership");
});

test("catch-up targets the clinic's patients the provider doesn't have yet", () => {
  assert.deepEqual(unassignedWhere("clinic-a", "amber"), {
    clinicId: "clinic-a",
    providerAssignments: { none: { providerId: "amber" } },
  });
});
