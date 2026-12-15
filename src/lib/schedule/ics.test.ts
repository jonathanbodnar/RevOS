import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIcs, escapeText, foldLine } from "./ics";

const NOW = new Date("2026-12-15T16:00:00Z");

test("text is escaped the way RFC 5545 asks", () => {
  assert.equal(escapeText("Consult; Jane, D.\nline\\two"), "Consult\\; Jane\\, D.\\nline\\\\two");
});

test("long lines fold at 75 octets, continuation lines start with a space, multi-byte characters stay whole", () => {
  const line = `SUMMARY:${"é".repeat(60)}`;
  const folded = foldLine(line);
  const parts = folded.split("\r\n");
  assert.ok(parts.length > 1);
  for (const [i, p] of parts.entries()) {
    assert.ok(Buffer.byteLength(p, "utf8") <= 75, `part ${i} is ${Buffer.byteLength(p, "utf8")} bytes`);
    if (i > 0) assert.ok(p.startsWith(" "));
  }
  assert.equal(parts.map((p, i) => (i ? p.slice(1) : p)).join(""), line);
  assert.equal(foldLine("SHORT:1"), "SHORT:1");
});

test("a calendar with a timed consult and an all-day shift: UTC times, VALUE=DATE, CRLF endings", () => {
  const ics = buildIcs(
    "Frisco · RevOS",
    [
      {
        uid: "consult-lead1@revosportal.com",
        kind: "timed",
        start: new Date("2026-12-16T16:00:00Z"),
        end: new Date("2026-12-16T17:00:00Z"),
        summary: "Consult: Jane D.",
        location: "Frisco Body Contouring",
        description: "Booked by the RevOS call center.",
      },
      { uid: "shift-1@revosportal.com", kind: "all_day", day: "2026-12-31", summary: "Jenna Brook at Frisco", tentative: true },
    ],
    NOW,
  );
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  assert.ok(!/[^\r]\n/.test(ics), "every line ends with CRLF");
  assert.match(ics, /X-WR-CALNAME:Frisco · RevOS\r\n/);
  assert.match(ics, /DTSTART:20261216T160000Z\r\nDTEND:20261216T170000Z\r\n/);
  assert.match(ics, /DTSTAMP:20261215T160000Z/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101\r\n/, "an all-day line ends the next day, across the year");
  assert.match(ics, /STATUS:TENTATIVE/);
  assert.match(ics, /LOCATION:Frisco Body Contouring/);
  assert.equal((ics.match(/BEGIN:VEVENT/g) ?? []).length, 2);
});
