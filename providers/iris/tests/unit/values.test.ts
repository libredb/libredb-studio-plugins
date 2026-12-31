/** The cells of both answers, type by type, and what of the first is open. */
import { describe, expect, test } from "bun:test";
import { type Cell, Nested, Numeral } from "../../src/answer";
import {
  columnsOf,
  cutNotice,
  firstValues,
  FRONT,
  NOT_BYTES,
  openColumns,
  openNotices,
  secondValues,
} from "../../src/values";

const one = (type: string, ...cells: readonly Cell[]) => ({
  columns: [{ name: "x", type }],
  rows: cells.map((cell) => [cell]),
});
const first = (type: string, ...cells: readonly Cell[]) => firstValues(one(type, ...cells)).map(([value]) => value);
const second = (type: string, ...cells: readonly Cell[]) => {
  const { rows, columns } = one(type, ...cells);
  return secondValues(rows, columns).map(([value]) => value);
};
const numeral = (text: string): Numeral => new Numeral(text);

describe("numbers", () => {
  test("a whole number is a number where that keeps its digits, and a text where it does not", () => {
    for (const type of ["INTEGER", "BIGINT", "SMALLINT", "TINYINT"]) {
      expect(first(type, numeral("7"), numeral("9007199254740993"))).toEqual([7, "9007199254740993"]);
      expect(second(type, "7", "-9223372036854775807", "")).toEqual([7, "-9223372036854775807", null]);
    }
  });

  test("a decimal keeps its digits, and has one in front of its point", () => {
    expect(first("NUMERIC(18,4)", numeral("-12345678901234.5678"), numeral("1.5"))).toEqual([
      "-12345678901234.5678",
      "1.5",
    ]);
    expect(second("DECIMAL(18,4)", ".25", "-.25", "10.5", "")).toEqual(["0.25", "-0.25", "10.5", null]);
  });

  test("a double is a number, with the three JSON has no form for", () => {
    expect(first("DOUBLE", numeral("1.5"), numeral(`1${"0".repeat(300)}`))).toEqual([1.5, 1e300]);
    expect(second("DOUBLE", ".5", "NAN", "INF", "-INF", "x", "")).toEqual([0.5, NaN, Infinity, -Infinity, "x", null]);
  });

  test("a BIT is true or false", () => {
    expect(first("BIT", true, false)).toEqual([true, false]);
    expect(second("BIT", "1", "0", "", "2")).toEqual([true, false, null, "2"]);
  });
});

describe("texts", () => {
  test("an empty text is a character of code 0, and nothing at all is null", () => {
    expect(first("VARCHAR(5)", "", "\0", "a", null, "\0a")).toEqual([null, "", "a", null, "\0a"]);
    expect(second("VARCHAR(5)", "", FRONT, `${FRONT}\0`, `${FRONT}{"a": 1}`, `${FRONT}${FRONT}`)).toEqual([
      null,
      "",
      "",
      '{"a": 1}',
      FRONT,
    ]);
  });

  test("one that came as an object is its text, and any other type is as it came", () => {
    expect(first("VARCHAR(5)", new Nested('{"a":1.50}'))).toEqual(['{"a":1.50}']);
    expect(first("GUID", "6F9619FF-8B86-D011-B42D-00C04FC964FF")).toEqual(["6F9619FF-8B86-D011-B42D-00C04FC964FF"]);
    expect(first("SOMETHING NEW", "x", numeral("1.50"))).toEqual(["x", "1.50"]);
  });

  test("a stream of the first answer is its address, which is not shown", () => {
    expect(first("LONGVARCHAR", "\u0001address", "")).toEqual(["(stream, not shown)", null]);
    expect(first("LONGVARBINARY", "\u0001address", null)).toEqual(["(stream, not shown)", null]);
    expect(second("LONGVARCHAR", `${FRONT}long`, "")).toEqual(["long", null]);
  });

  test("bytes are the characters of the answer", () => {
    expect(first("VARBINARY(9)", "\0\u00ffA", "\u0100", "")).toEqual([new Uint8Array([0, 255, 65]), NOT_BYTES, null]);
    for (const type of ["VARBINARY(9)", "LONGVARBINARY"]) {
      expect(second(type, `${FRONT}[1, 2]`, `${FRONT}\0\u00ff`, `${FRONT}\u0100`, FRONT, "")).toEqual([
        new Uint8Array(Buffer.from("[1, 2]")),
        new Uint8Array([0, 255]),
        NOT_BYTES,
        "",
        null,
      ]);
    }
  });
});

describe("times", () => {
  test("a date is counted from the last day of 1840", () => {
    expect(first("DATE", "1", "0", "67601", "2980013", "-672045", "", "2026-01-31", "99999999")).toEqual([
      "1841-01-01",
      "1840-12-31",
      "2026-01-31",
      "9999-12-31",
      "0001-01-01",
      null,
      "2026-01-31",
      "99999999",
    ]);
    // A day of the year 10000 has no form of four digits.
    expect(first("DATE", "2980014")).toEqual(["2980014"]);
  });

  test("a time is the seconds of the day", () => {
    expect(first("TIME", "0", "45296.789", "86399.999", "86400", "12:00:00", "3661")).toEqual([
      "00:00:00",
      "12:34:56.789",
      "23:59:59.999",
      "86400",
      "12:00:00",
      "01:01:01",
    ]);
  });

  test("a time is written the same in both answers, without the zeros at the end of its fraction", () => {
    expect(first("TIME", "3600.5", "01:00:00.500000", "00:00:00.000", "12:34:56.789")).toEqual([
      "01:00:00.5",
      "01:00:00.5",
      "00:00:00",
      "12:34:56.789",
    ]);
    expect(first("TIME", "01:00:00.050", `01:00:00.${"0".repeat(400_000)}1`)).toEqual([
      "01:00:00.05",
      `01:00:00.${"0".repeat(400_000)}1`,
    ]);
  });

  test("a time stamp is counted in microseconds, from two starts", () => {
    expect(
      first(
        "TIMESTAMP",
        "1154691367503635976",
        "1152921504606846976",
        "-6917529027641081856",
        "-6917529027641081857",
        "-6921599850041081856",
        "1406323805405846976",
        "2026-12-29 18:21:30",
        "5",
      ),
    ).toEqual([
      "2026-01-31 12:34:56.789",
      "1970-01-01 00:00:00",
      "1970-01-01 00:00:00",
      "1969-12-31 23:59:59.999999",
      "1841-01-01 00:00:00",
      "9999-12-31 23:59:59",
      "2026-12-29 18:21:30",
      "5",
    ]);
    expect(first("TIMESTAMP", "1152921504606846977", "500000000000000000", "9223372036854775807")).toEqual([
      "1970-01-01 00:00:00.000001",
      "500000000000000000",
      "9223372036854775807",
    ]);
  });
});

describe("what is open", () => {
  test("a zero, a false, an object, and any stream that is there", () => {
    const columns = [
      "INTEGER",
      "NUMERIC(5,2)",
      "DOUBLE",
      "BIT",
      "VARCHAR(5)",
      "LONGVARCHAR",
      "VARCHAR(5)",
      "DATE",
      "VARBINARY(5)",
    ];
    const set = {
      columns: columns.map((type, at) => ({ name: `c${at}`, type })),
      rows: [
        [numeral("1"), numeral("0.5"), numeral("10"), true, "0", "", "", "0", "a"],
        [
          numeral("0"),
          numeral("0.00"),
          numeral("-0.0"),
          false,
          new Nested("[]"),
          "\u0001x",
          "\0",
          "",
          new Nested("[]"),
        ],
      ],
    };
    expect(openColumns(set)).toEqual([0, 1, 2, 3, 4, 5, 8]);
    expect(openColumns({ ...set, rows: set.rows.slice(0, 1) })).toEqual([]);
    const notices = openNotices(set, openColumns(set));
    expect(notices).toEqual([
      "This API answers a null number as 0, so 0 in columns c0, c1, c2 may be null. Write X || '' for a column X to see the difference.",
      "This API answers a null BIT as false, so false in column c3 may be null. Write X || '' for a column X to see the difference.",
      "The server sent the text in column c4 as JSON, so its spaces and repeated names may be lost.",
      "The server sent the bytes in column c8 as JSON, so some of them may be lost.",
      "This answer does not hold the streams in column c5. Read one with SUBSTRING(X, 1, 65536).",
    ]);
  });

  test("a notice names five columns, and none whose name would draw something else", () => {
    const named = (...names: readonly string[]) => {
      const set = { columns: names.map((name) => ({ name, type: "BIT" })), rows: [names.map(() => false)] };
      return openNotices(set, openColumns(set))[0];
    };
    expect(named("a", "b", "c", "d", "e", "f", "g")).toContain("false in columns a, b, c, d, e and 2 more may be null");
    expect(named("n".repeat(301), "b")).toContain("false in 2 columns may be null");
    expect(named("a\u202eb")).toContain(String.raw`a\u202eb`);
  });

  test("a stream that was cut says so", () => {
    const columns = [
      { name: "a", type: "LONGVARCHAR" },
      { name: "b", type: "LONGVARBINARY" },
      { name: "c", type: "VARCHAR(70000)" },
    ];
    const long = "x".repeat(65_536);
    expect(cutNotice(columns, [[`${FRONT}${long}`, `${FRONT}${long}`, long]])).toContain(
      "there may be more in columns a, b.",
    );
    expect(cutNotice(columns, [[`${FRONT}${long.slice(1)}`, `${FRONT}${long.slice(1)}`, long]])).toBeUndefined();
  });
});

test("columns of one name are told apart", () => {
  const columns = columnsOf([
    { name: "a", type: "INTEGER" },
    { name: "a", type: "DATE" },
  ]);
  expect(new Set(columns.map(({ name }) => name)).size).toBe(2);
  expect(columns.map(({ type }) => type)).toEqual(["INTEGER", "DATE"]);
});
