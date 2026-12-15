import test from "node:test";
import assert from "node:assert/strict";
import { matchImplementor, matchPatients, methodFrom, moneyCell, parseWorkbook, sectionRange } from "./workbook";

// The revenue workbook's shape with made-up rows (never real patients).

const HEADER = ["Patient Name", "Week", "Month", "Date", "Previous or New", "Method", "RevOS", "Care Credit / Cash / PatientNow / Cherry", "Scheduled", "Confirmed", "RMR", "Payment Start", "Confirmed", "Implementer", "Notes", "Days on Program"];
const PAYOUT_HEADER = [...HEADER, "Check"];
const row = (name: string, date: string | null, revos: string | null, outside: string | null, extra: Partial<{ method: string; notes: string; implementer: string; rmr: string; start: string; check: string }> = {}) => {
  const r: (string | null)[] = Array(PAYOUT_HEADER.length).fill(null);
  r[0] = name;
  r[3] = date;
  r[5] = extra.method ?? null;
  r[6] = revos;
  r[7] = outside;
  r[10] = extra.rmr ?? "250";
  r[11] = extra.start ?? null;
  r[13] = extra.implementer ?? "Sam";
  r[14] = extra.notes ?? null;
  r[16] = extra.check ?? null;
  return r;
};

test("money cells: dollars, commas, negatives and spreadsheet errors", () => {
  assert.equal(moneyCell("1500"), 150_000);
  assert.equal(moneyCell("$1,558.89"), 155_889);
  assert.equal(moneyCell("-890"), -89_000);
  assert.equal(moneyCell("(890)"), -89_000);
  assert.equal(moneyCell(250), 25_000);
  assert.equal(moneyCell("#REF!"), null);
  assert.equal(moneyCell(""), null);
  assert.equal(moneyCell("abc"), null);
});

test("method words: Care Credit, Cherry, PatientNow, cash, else nothing", () => {
  assert.equal(methodFrom("Care Credit"), "care_credit");
  assert.equal(methodFrom("", "paid with CareCredit 12 mo"), "care_credit");
  assert.equal(methodFrom("cherry"), "cherry");
  assert.equal(methodFrom("Patient Now"), "patientnow");
  assert.equal(methodFrom("CASH"), "cash");
  assert.equal(methodFrom("", null), null);
});

test("Members and Payout: sales read by header, the same sale once, sections and checks", () => {
  const parsed = parseWorkbook([
    { name: "Stats", rows: [["Total", "5"]] },
    {
      name: "Members",
      rows: [
        HEADER,
        row("Pat Example", "2026-10-02", "1500", null, { start: "2026-11-01" }),
        row("Lee Sample", "2026-10-05", null, "1500", { method: "Cherry" }),
        row("No Date", null, "1500", null),
        [null, null, null, null, null, null, "43368"], // a totals row
      ],
    },
    {
      name: "Payout",
      rows: [
        PAYOUT_HEADER,
        ["10/2-10/25 Payout"],
        row("Pat Example", "2026-10-02", "1500", null, { start: "2026-11-01", check: "610" }),
        row("Lee Sample", "2026-10-05", null, "1500", { method: "Cherry", check: "-890" }),
        ["8/31-10/1 Payout"],
        row("Kim Test", "2026-09-10", "3000", null, { check: "1360", implementer: "Alex" }),
      ],
    },
    {
      name: "Invoices",
      rows: [
        ["Summary"],
        ["Owed", "8000"],
        [null],
        ["Type", "Date", "Invoice", "Due", "Paid", "Remaining", "Notes"],
        ["Care Credit", "2026-10-20", "097", "800", "0", "800", null],
        ["Cash", "2026-11-03", "117", "7670", "7670", "0", "paid by check"],
        [null, null, null, null, null, null, null],
      ],
    },
  ]);
  assert.deepEqual(parsed.tabs, ["Payout", "Members", "Invoices"]);
  assert.equal(parsed.sales.length, 3, "Members repeats two Payout sales; each counted once");
  const pat = parsed.sales.find((s) => s.name === "Pat Example")!;
  assert.equal(pat.sheet, "Payout", "the Payout row (with its check) wins");
  assert.equal(pat.revosCents, 150_000);
  assert.equal(pat.checkCents, 61_000);
  assert.equal(pat.paymentStart, "2026-11-01");
  assert.equal(pat.rmrCents, 25_000);
  assert.equal(pat.section, "10/2-10/25 Payout");
  const lee = parsed.sales.find((s) => s.name === "Lee Sample")!;
  assert.equal(lee.outsideCents, 150_000);
  assert.equal(lee.outsideMethod, "cherry");
  assert.ok(parsed.skipped.some((s) => s.sheet === "Members" && /No sale date/.test(s.reason)));
  assert.deepEqual(
    parsed.checks.map((c) => [c.section, c.first, c.last, c.totalCents, c.lines]),
    [
      ["10/2-10/25 Payout", "2026-10-02", "2026-10-25", 61_000 - 89_000, 2],
      ["8/31-10/1 Payout", "2026-08-31", "2026-10-01", 136_000, 1],
    ],
  );
  assert.deepEqual(
    parsed.invoices.map((i) => [i.number, i.type, i.date, i.dueCents, i.paidCents]),
    [
      ["097", "Care Credit", "2026-10-20", 80_000, 0],
      ["117", "Cash", "2026-11-03", 767_000, 767_000],
    ],
  );
});

test("a workbook without the expected headers is reported, not guessed", () => {
  const parsed = parseWorkbook([{ name: "Members", rows: [["Name", "Something"], ["Pat", "x"]] }]);
  assert.equal(parsed.sales.length, 0);
  assert.equal(parsed.skipped.length, 1);
});

test("section titles: year from the sales, and a range across New Year", () => {
  assert.deepEqual(sectionRange("10/2-10/25 Payout", ["2026-10-02"]), { first: "2026-10-02", last: "2026-10-25" });
  assert.deepEqual(sectionRange("12/16-1/14 checks", ["2026-12-20"]), { first: "2026-12-16", last: "2027-01-14" });
  assert.deepEqual(sectionRange("Payout week", ["2026-12-20"]), { first: null, last: null });
});

test("names: exact, 'Last, First', and first name + last initial; ambiguity is kept", () => {
  const patients = [
    { id: "a", firstName: "Pat", lastName: "Example" },
    { id: "b", firstName: "Pat", lastName: "Other" },
    { id: "c", firstName: "Lee", lastName: "Sample" },
    { id: "d", firstName: "Lee", lastName: "Sample" },
  ];
  assert.deepEqual(matchPatients("pat example", patients).map((p) => p.id), ["a"]);
  assert.deepEqual(matchPatients("Example, Pat", patients).map((p) => p.id), ["a"]);
  assert.deepEqual(matchPatients("Pat E.", patients).map((p) => p.id), ["a"]);
  assert.deepEqual(matchPatients("Lee Sample", patients).map((p) => p.id), ["c", "d"], "two patients share it");
  assert.deepEqual(matchPatients("Nobody Here", patients), []);
  const imps = [{ id: "1", name: "Sam Rivers" }, { id: "2", name: "Alex Stone" }, { id: "3", name: "Alex Brook" }];
  assert.equal(matchImplementor("Sam Rivers", imps)?.id, "1");
  assert.equal(matchImplementor("Sam", imps)?.id, "1", "a unique first name");
  assert.equal(matchImplementor("Alex", imps), null, "two Alexes");
  assert.equal(matchImplementor("Jordan", imps), null);
});
