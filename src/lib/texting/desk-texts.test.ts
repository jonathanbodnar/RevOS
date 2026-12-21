import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DESK_TEXTS,
  DESK_TEXT_KEYS,
  deskTextProblems,
  deskTextToSend,
  noFollowUpText,
  reasonListProblems,
  safeFirstName,
  renderDeskText,
  resolveDeskTexts,
  statusForOutcome,
} from "./desk-texts";
import { MAX_TEXT_LENGTH } from "./messages";

// The desk's texts: one wording for every clinic, checked like every text.

test("every default passes its own checks", () => {
  for (const k of DESK_TEXT_KEYS) assert.deepEqual(deskTextProblems(k, DEFAULT_DESK_TEXTS[k]), [], k);
});

test("a wording must keep the brand, the STOP line, its date and time, and a reminder's Reply YES", () => {
  assert.ok(deskTextProblems("appt_booked", "Premier Wellness: See you at {{clinic}}. Reply STOP to opt out.").some((p) => p.includes("{{date}}")));
  assert.ok(deskTextProblems("appt_d1", "Premier Wellness: See you tomorrow at {{time}}. Reply STOP to opt out.").some((p) => p.includes("Reply YES")));
  assert.ok(deskTextProblems("status_noanswer", "Hi {{firstName}}. Reply STOP to opt out.").some((p) => p.includes("Start with")));
  assert.ok(deskTextProblems("status_noanswer", "Premier Wellness: Hi {{firstName}}, see {{time}}. Reply STOP to opt out.").some((p) => p.includes("{{time}} isn't available")));
  assert.ok(deskTextProblems("status_noanswer", "Premier Wellness: Hi, see bit.ly/x. Reply STOP to opt out.").length > 0);
});

test("no address: its sentence is left out; no clinic phone: the appointment texts' approved wording without it, a status text uses Premier's", () => {
  const v = { clinic: "Oak Clinic", day: "Tuesday", date: "Dec 8", time: "2:30 PM", address: null, clinicPhone: null };
  const t = renderDeskText(DEFAULT_DESK_TEXTS.appt_booked, v, "appt_booked");
  assert.equal(t, "Premier Wellness: Your appointment at Oak Clinic is booked for Tuesday, Dec 8 at 2:30 PM. Reply STOP to opt out.");
  assert.equal(
    renderDeskText(DEFAULT_DESK_TEXTS.appt_d1, v, "appt_d1"),
    "Premier Wellness: Reminder, you have an appointment at Oak Clinic tomorrow, Dec 8 at 2:30 PM. Reply YES to confirm. Reply STOP to opt out.",
  );
  assert.match(renderDeskText(DEFAULT_DESK_TEXTS.status_noanswer, { ...v, firstName: "Pat" }, "status_noanswer"), /Call \(214\) 905-5080 or reply here/);
  const long = renderDeskText(DEFAULT_DESK_TEXTS.appt_booked, {
    clinic: "The Very Long Named Wellness and Aesthetics Center of North Texas at Preston Hollow Village".repeat(2),
    day: "Wednesday",
    date: "Sep 30",
    time: "12:45 PM",
    address: "12345 Northwest Highway Suite 1000, Building C, Second Floor, Dallas, TX 75220",
    clinicPhone: "(214) 555-0199",
  });
  assert.ok(long.length <= MAX_TEXT_LENGTH && long.endsWith("Reply STOP to opt out."), long);
});

test("settings: booked, moved and cancelled are on unless switched off; reasons fall back to the defaults", () => {
  const d = resolveDeskTexts(null);
  assert.deepEqual(d.statusOn, { book: true, resch: true, cancel: true, cb: false, na: false, ni: false });
  const s = resolveDeskTexts({ statusTextsJson: JSON.stringify({ book: false, na: true }), statusReasonsJson: JSON.stringify({ ni: ["Price", "Price"] }) });
  assert.equal(s.statusOn.book, false);
  assert.equal(s.statusOn.na, true);
  // A list that fails its checks (a repeat) isn't used.
  assert.equal(s.reasons.ni[0], "Price");
  assert.ok(s.reasons.ni.length > 2);
  assert.deepEqual(resolveDeskTexts({ statusTextsJson: "not json" }).statusOn, d.statusOn);
});

test("reason lists: at least one, at most 12, short, no repeats", () => {
  assert.deepEqual(reasonListProblems(["Price", "Timing"]), []);
  assert.ok(reasonListProblems([]).length);
  assert.ok(reasonListProblems(Array.from({ length: 13 }, (_, i) => `R${i}`)).length);
  assert.ok(reasonListProblems(["x".repeat(41)]).length);
  assert.ok(reasonListProblems(["Price", "price"]).length);
});

test("voicemail counts as no answer", () => {
  assert.equal(statusForOutcome("vm"), "na");
  assert.equal(statusForOutcome("dnq"), null);
});

test("a wording that loses the brand, the time or Reply YES when the address is left out is refused, and never sent", () => {
  const inline = "Premier Wellness: Your appointment at {{clinic}}, {{address}}, is booked for {{day}}, {{date}} at {{time}}. Questions? Call {{clinicPhone}}. Reply STOP to opt out.";
  assert.ok(deskTextProblems("appt_booked", inline).some((p) => p.includes("of their own")), deskTextProblems("appt_booked", inline).join(" | "));
  const yes = "Premier Wellness: Reminder, tomorrow at {{time}} at {{address}}, reply YES to confirm. Reply STOP to opt out.";
  assert.ok(deskTextProblems("appt_d1", yes).length > 0);
  // Saved anyway (say, before this check): the default goes instead.
  const out = deskTextToSend("appt_booked", { appt_booked: inline }, { clinic: "Oak Clinic", day: "Tuesday", date: "Dec 8", time: "2:30 PM", address: null, clinicPhone: "(214) 555-0100" });
  assert.equal(out.fellBack, true);
  assert.match(out.text, /^Premier Wellness: Your appointment at Oak Clinic is booked for Tuesday, Dec 8 at 2:30 PM\./);
});

test("first names: a plain name, else 'there'", () => {
  assert.equal(safeFirstName("Mary-Jo Smith"), "Mary-Jo");
  assert.equal(safeFirstName("O'Neil"), "O'Neil");
  for (const bad of ["bit.ly/abc", "Ozempic", "x".repeat(40), "", null, "J0hn"]) assert.equal(safeFirstName(bad), "there", String(bad));
});

test("not-interested reasons that mean 'never wanted texts' get no follow-up", () => {
  assert.equal(noFollowUpText("Didn't ask to be contacted"), true);
  assert.equal(noFollowUpText("Wrong number"), true);
  assert.equal(noFollowUpText("Price"), false);
  assert.equal(noFollowUpText(null), false);
});
