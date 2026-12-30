/** The words of dates and times against those the servers printed themselves, in each zone they were captured in. */
import { describe, expect, test } from "bun:test";
import { zoneOf } from "../../src/times";
import { Moment } from "../../src/values";
import { capturedRead, capturedTimes, SERVERS } from "../helpers/captures";

const words = (zone: string | undefined, form: Moment["form"], ms: number, nanos = 0): string =>
  zoneOf(zone).words(new Moment(form, ms, nanos));

/** The server prints a fraction to its last digit that is not 0 and leaves none out: "12:00:00.0" is 12:00:00. */
const trimmed = (text: string): string => text.replace(/\.0$/, "");

test.each(capturedTimes())("the words of $zone are the server's", ({ zone, times }) => {
  expect(times.length).toBe(39);
  expect(zoneOf(zone).known).toBe(true);
  expect(times.map(({ form, ms, nanos }) => words(zone, form, ms, nanos))).toEqual(
    times.map((time) => trimmed(time.words)),
  );
});

test.each(SERVERS)("the words of a node in Europe/Rome are those %s prints", async (server) => {
  const read = capturedRead(server);
  const { rows } = await read(
    "SELECT DA, TM, TS, CAST(DA AS VARCHAR), CAST(TM AS VARCHAR), CAST(TS AS VARCHAR) FROM TIMES ORDER BY ID",
    20,
  );
  expect(rows).toHaveLength(13);
  const own = rows.map((row) => row.slice(0, 3).map((cell) => zoneOf("Europe/Rome").words(cell as Moment)));
  const said = rows.map((row) => row.slice(3).map((text) => trimmed(String(text))));
  // One engine prints no fraction; what it sends has the milliseconds all the same.
  const asPrinted = own.map((row, at) =>
    row.map((text, column) => (said[at]![column]!.includes(".") ? text : text.replace(/\.\d+$/, ""))),
  );
  // It also counts the days before 15 October 1582 in the calendar of today, both as it writes and as it prints them.
  const from = server.endsWith("calcite") ? 2 : 0;
  expect(asPrinted.slice(from)).toEqual(said.slice(from));
  if (from > 0) expect([own[0]![0], own[1]![0]]).toEqual(["0001-01-03", "1582-09-24"]);
});

test("a date is the server's midnight, also where its rules for the zone are older or newer than those here", () => {
  const midnight = Date.UTC(2026, 6, 1);
  for (const hours of [-1, 0, 1]) expect(words("UTC", "DATE", midnight + hours * 3_600_000)).toBe("2026-07-01");
  // A day that begins at one, since the clock went on at midnight.
  expect(words("America/Santiago", "DATE", Date.UTC(2026, 8, 6, 4))).toBe("2026-09-06");
});

describe("a change of the clock", () => {
  test("has both of its hours, each as the server would print it", () => {
    const second = Date.UTC(2026, 9, 25, 1, 30);
    expect([words("Europe/Rome", "TIMESTAMP", second - 3_600_000), words("Europe/Rome", "TIMESTAMP", second)]).toEqual([
      "2026-10-25 02:30:00",
      "2026-10-25 02:30:00",
    ]);
    const first = Date.UTC(2026, 2, 29, 1);
    expect([words("Europe/Rome", "TIME", first - 1), words("Europe/Rome", "TIME", first)]).toEqual([
      "01:59:59.999",
      "03:00:00",
    ]);
  });

  test("that comes inside of an hour of UTC counts from there on", () => {
    const change = Date.UTC(2025, 9, 4, 15, 30);
    expect([-600_000, 0, 600_000].map((at) => words("Australia/Lord_Howe", "TIMESTAMP", change + at))).toEqual([
      "2025-10-05 01:50:00",
      "2025-10-05 02:30:00",
      "2025-10-05 02:40:00",
    ]);
  });
});

test("the calendar of its time, a year before 1 and an instant no date reaches", () => {
  const day = 86_400_000;
  const gregorian = Date.UTC(1582, 9, 15);
  expect([words("UTC", "DATE", gregorian - day), words("UTC", "DATE", gregorian)]).toEqual([
    "1582-10-04",
    "1582-10-15",
  ]);
  expect(words("UTC", "DATE", -62_135_769_600_000 - day)).toBe("0000-12-31");
  expect(words("UTC", "DATE", -62_135_769_600_000 - 400 * day)).toStartWith("-0001-");
  expect(words("UTC", "TIMESTAMP", 9e15)).toBe("9000000000000000 ms");
  expect(words("UTC", "TIMESTAMP", 1, 5)).toBe("1970-01-01 00:00:00.001000005");
});

test("a zone nobody knows, and none, are told and read in UTC", () => {
  for (const name of [undefined, "Mars/Olympus"]) {
    expect(zoneOf(name).known).toBe(false);
    expect(words(name, "TIMESTAMP", 0)).toBe("1970-01-01 00:00:00");
  }
});

test("a node in GMT is in a zone that is known, with an offset or without", () => {
  const noon = { form: "TIMESTAMP", ms: Date.UTC(2026, 0, 1, 12), nanos: 0 } as never;
  expect([zoneOf("GMT").known, zoneOf("GMT").words(noon)]).toEqual([true, "2026-01-01 12:00:00"]);
  expect([zoneOf("GMT+03:00").known, zoneOf("GMT+03:00").words(noon)]).toEqual([true, "2026-01-01 15:00:00"]);
});
