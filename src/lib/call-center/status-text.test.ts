import { test } from "node:test";
import assert from "node:assert/strict";
import { STAGES } from "./stages";
import { SHEET_STATUSES, readStatus, sameStatus, statusDetail, statusLabel, type LabelLead } from "./status-text";

const lead = (o: Partial<LabelLead> = {}): LabelLead => ({
  stage: "new",
  attempts: 0,
  lostReason: null,
  callbackReason: null,
  bookedVia: null,
  ...o,
});

test("reads every status on the St. Mary's sheet (the current template)", () => {
  const cases: [string, ReturnType<typeof readStatus>][] = [
    ["Location", { stage: "dnq", lostReason: "Location" }],
    ["Service Not Offered", { stage: "dnq", lostReason: "Service not offered" }],
    ["Wrong Number", { stage: "dnq", lostReason: "Wrong number" }],
    ["Busy Signal", { stage: "dnq", lostReason: "Busy signal" }],
    ["Spam ", { stage: "dnq", lostReason: "Spam" }],
    ["Attempt 1", { stage: "cycle", attempts: 1 }],
    ["Attempt 2", { stage: "cycle", attempts: 2 }],
    ["Attempt 3", { stage: "cycle", attempts: 3 }],
    ["Lost - Unable to Contact", { stage: "lost", lostReason: "Unable to contact" }],
    ["Call Back - Must have a callback date and time", { stage: "nurture", callbackReason: "Call back" }],
    ["Not a good time - Must have a callback date and time", { stage: "nurture", callbackReason: "Not a good time" }],
    ["Not Interested", { stage: "lost", lostReason: "Not interested" }],
    ["Phone Call Kill", { stage: "lost", lostReason: "Phone call kill" }],
    ["Unable to Contact", { stage: "lost", lostReason: "Unable to contact" }],
    ["Appointment Set via Phone ", { stage: "booked", bookedVia: "phone" }],
    ["Booked through automation ", { stage: "booked", bookedVia: "automation" }],
    ["", { stage: "new" }],
  ];
  for (const [text, want] of cases) assert.deepEqual(readStatus(text), want, text);
});

test("reads the older sheet's statuses (Youthful Magnolia)", () => {
  const cases: [string, string][] = [
    ["Not Called Yet", "new"],
    ["New Lead", "new"],
    ["No Answer", "cycle"],
    ["Voicemail", "cycle"],
    ["Nurturing", "nurture"],
    ["Lost", "lost"],
    ["Not Qualified", "dnq"],
    ["Booked ", "booked"],
    ["Booked then cancelled", "resched"],
  ];
  for (const [text, stage] of cases) assert.equal(readStatus(text).stage, stage, text);
});

test("every label the sync writes reads back as the same status", () => {
  const leads: LabelLead[] = [
    lead(),
    lead({ stage: "cycle", attempts: 1 }),
    lead({ stage: "cycle", attempts: 3 }),
    lead({ stage: "nurture", callbackReason: "Call back" }),
    lead({ stage: "nurture", callbackReason: "Not a good time" }),
    lead({ stage: "booked", bookedVia: "phone" }),
    lead({ stage: "booked", bookedVia: "automation" }),
    lead({ stage: "resched" }),
    lead({ stage: "handed" }),
    lead({ stage: "showed" }),
    lead({ stage: "lost", lostReason: "Unable to contact" }),
    lead({ stage: "lost", lostReason: "Not interested" }),
    lead({ stage: "lost", lostReason: "Phone call kill" }),
    lead({ stage: "dnq", lostReason: "Wrong number" }),
    lead({ stage: "dnq", lostReason: "Service not offered" }),
    lead({ stage: "dnq" }),
    lead({ stage: "dnc" }),
  ];
  for (const style of ["detailed", "simple"] as const) {
    for (const l of leads) {
      const text = statusLabel(l, style);
      assert.equal(readStatus(text).stage, l.stage, `${style}: ${text}`);
      assert.ok(text === "" || SHEET_STATUSES[style].includes(text), `${style} dropdown lacks "${text}"`);
      if (style === "detailed") assert.ok(sameStatus(text, l), `detailed round trip: ${text}`);
    }
  }
  // Every stage has a label in both styles (blank only for "new" on the detailed sheet).
  for (const stage of STAGES) {
    assert.notEqual(statusLabel(lead({ stage }), "simple"), "", stage);
    if (stage !== "new") assert.notEqual(statusLabel(lead({ stage }), "detailed"), "", stage);
  }
});

test("the sheet's own wording is kept when it already means the lead's status", () => {
  assert.equal(sameStatus("New Lead", lead()), true);
  assert.equal(sameStatus("Voicemail", lead({ stage: "cycle", attempts: 2 })), true);
  assert.equal(sameStatus("Attempt 1", lead({ stage: "cycle", attempts: 2 })), false);
  assert.equal(sameStatus("Not a good time", lead({ stage: "nurture", callbackReason: "Call back" })), false);
  assert.equal(sameStatus("Nurturing", lead({ stage: "nurture", callbackReason: "Not a good time" })), true);
  assert.equal(sameStatus("Wrong Number", lead({ stage: "dnq", lostReason: "Spam" })), false);
  assert.equal(sameStatus("Not Qualified", lead({ stage: "dnq", lostReason: "Spam" })), true);
  assert.equal(sameStatus("Booked through automation", lead({ stage: "booked", bookedVia: "phone" })), false);
  assert.equal(sameStatus("Booked", lead({ stage: "booked", bookedVia: "automation" })), true);
  assert.equal(sameStatus("Lost", lead({ stage: "booked" })), false);
});

test("desk status detail", () => {
  assert.equal(statusDetail(lead({ stage: "cycle", attempts: 2 })), "try 2");
  assert.equal(statusDetail(lead({ stage: "dnq", lostReason: "Spam" })), "Spam");
  assert.equal(statusDetail(lead({ stage: "nurture", callbackReason: "Not a good time" })), "Not a good time");
  assert.equal(statusDetail(lead({ stage: "booked", bookedVia: "automation" })), "booked online");
  assert.equal(statusDetail(lead()), null);
});
