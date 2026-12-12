/**
 * How a result of the driver reads as the contract's columns and cells (src/values.ts): each column named by its alias
 * and typed by Firebird's own spelling of the type the server described, rows read positionally, and every value
 * exact: an exact numeric and a DECFLOAT as decimal text, a zoneless DATE, TIME or TIMESTAMP as the stored text the
 * driver answers under `dateStrings`, a TIMESTAMP WITH TIME ZONE as its instant and a TIME WITH TIME ZONE as its UTC
 * time.
 *
 * The zone tests set `process.env.TZ`, which Bun reads again at each change on every platform; this file runs in a
 * process of its own (tests/run-tests.ts), so no other file sees the change.
 */
import { describe, expect, test } from "bun:test";
import { SQL_TYPES } from "node-firebird";
import type { FirebirdColumn } from "../../src/driver";
import { QueryError } from "../../src/errors";
import { cellsOf, columnsOf, columnTypeName, SQL_TYPE_CODES } from "../../src/values";

function column(type: number, fields: Partial<FirebirdColumn> = {}): FirebirdColumn {
  return { type, subType: 0, scale: 0, length: 0, nullable: true, alias: "C", ...fields };
}

const C = SQL_TYPE_CODES;

describe("the columns", () => {
  test("each code the package reads is the driver's own, and the one it does not is the dialect 1 QUAD", () => {
    for (const [name, code] of Object.entries(SQL_TYPE_CODES)) expect(SQL_TYPES[name]).toBe(code);
    expect(Object.keys(SQL_TYPES).filter((name) => !(name in SQL_TYPE_CODES))).toEqual(["SQL_QUAD"]);
  });

  test("an integer type is itself, or the exact numeric its sub-type or scale makes it", () => {
    expect(columnTypeName(column(C.SQL_SHORT))).toBe("SMALLINT");
    expect(columnTypeName(column(C.SQL_LONG))).toBe("INTEGER");
    expect(columnTypeName(column(C.SQL_INT64))).toBe("BIGINT");
    expect(columnTypeName(column(C.SQL_INT128))).toBe("INT128");
    expect(columnTypeName(column(C.SQL_INT64, { subType: 1, scale: -2 }))).toBe("NUMERIC");
    expect(columnTypeName(column(C.SQL_LONG, { subType: 2, scale: -2 }))).toBe("DECIMAL");
    // An expression's exact numeric is described with a scale and no sub-type.
    expect(columnTypeName(column(C.SQL_INT64, { scale: -4 }))).toBe("NUMERIC");
  });

  test("every other type is Firebird's own spelling, a BLOB of sub-type 1 a text BLOB", () => {
    for (const [code, name] of [
      [C.SQL_TEXT, "CHAR"],
      [C.SQL_VARYING, "VARCHAR"],
      [C.SQL_FLOAT, "FLOAT"],
      [C.SQL_DOUBLE, "DOUBLE PRECISION"],
      [C.SQL_TIMESTAMP, "TIMESTAMP"],
      [C.SQL_TYPE_DATE, "DATE"],
      [C.SQL_TYPE_TIME, "TIME"],
      [C.SQL_BOOLEAN, "BOOLEAN"],
      [C.SQL_DEC16, "DECFLOAT(16)"],
      [C.SQL_DEC34, "DECFLOAT(34)"],
      [C.SQL_TIMESTAMP_TZ, "TIMESTAMP WITH TIME ZONE"],
      [C.SQL_TIMESTAMP_TZ_EX, "TIMESTAMP WITH TIME ZONE"],
      [C.SQL_TIME_TZ, "TIME WITH TIME ZONE"],
      [C.SQL_TIME_TZ_EX, "TIME WITH TIME ZONE"],
      [C.SQL_NULL, "NULL"],
    ] as const) {
      expect(columnTypeName(column(code))).toBe(name);
    }
    expect(columnTypeName(column(C.SQL_BLOB, { subType: 1 }))).toBe("BLOB SUB_TYPE TEXT");
    expect(columnTypeName(column(C.SQL_BLOB))).toBe("BLOB");
  });

  test("a type code the package does not read, and a column with no name, are refused naming them", () => {
    expect(() => columnTypeName(column(550))).toThrow(
      new QueryError("Firebird described a column of type code 550, which this provider does not read."),
    );
    expect(() => columnsOf([column(C.SQL_LONG), column(C.SQL_LONG, { alias: "" })])).toThrow(
      "Firebird described column 2 of this result with no name.",
    );
  });

  test("two columns of one name each keep their own column and cell", () => {
    const columns = columnsOf([column(C.SQL_LONG, { alias: "ID" }), column(C.SQL_VARYING, { alias: "ID" })]);
    expect(columns).toEqual([
      { name: "ID", type: "INTEGER" },
      { name: "ID", type: "VARCHAR" },
    ]);
    expect(cellsOf([1, "one"], [column(C.SQL_LONG), column(C.SQL_VARYING)])).toEqual([1, "one"]);
  });
});

/** Runs `work` with the process's zone set to `zone`, then sets the zone back. */
function inZone(zone: string, work: () => void): void {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    work();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

describe("the cells", () => {
  test("a scaled SMALLINT or INTEGER, which the driver answers as a number, is its exact decimal text", () => {
    expect(
      cellsOf(
        [123.45, -0.05, 7, 3],
        [
          column(C.SQL_LONG, { subType: 1, scale: -2 }),
          column(C.SQL_SHORT, { subType: 2, scale: -2 }),
          column(C.SQL_LONG, { scale: -3 }),
          column(C.SQL_LONG),
        ],
      ),
    ).toEqual(["123.45", "-0.05", "7.000", 3]);
  });

  test("a BIGINT, an INT128 and their exact numerics stay the driver's exact text", () => {
    expect(
      cellsOf(
        ["9007199254740993", "170141183460469231731687303715884105727", "12.30"],
        [column(C.SQL_INT64), column(C.SQL_INT128), column(C.SQL_INT64, { subType: 1, scale: -2 })],
      ),
    ).toEqual(["9007199254740993", "170141183460469231731687303715884105727", "12.30"]);
  });

  test("a DECFLOAT is the driver's decimal text, and its special values Firebird's own words for them", () => {
    // node-firebird 2.27.0 answers a finite DECFLOAT as its decimal text and a special value as a number (MEASURED
    // 2026-12-12 against Firebird 5.0.4): NaN, Infinity and -Infinity, a signed or signalling NaN read as NaN.
    expect(
      cellsOf(
        [
          "12345678901234567890.123",
          "-0.000123",
          "1E+300",
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        ],
        [
          column(C.SQL_DEC34),
          column(C.SQL_DEC16),
          column(C.SQL_DEC34),
          column(C.SQL_DEC16),
          column(C.SQL_DEC34),
          column(C.SQL_DEC16),
        ],
      ),
    ).toEqual(["12345678901234567890.123", "-0.000123", "1E+300", "NaN", "Infinity", "-Infinity"]);
  });

  test("a finite DECFLOAT the driver answered as a number is refused, naming its column", () => {
    expect(() => cellsOf([1.5], [column(C.SQL_DEC16, { alias: "PRICE" })])).toThrow(
      new QueryError("node-firebird answered the DECFLOAT in column PRICE as the number 1.5, not as its decimal text."),
    );
  });

  test("a DATE, a TIME and a TIMESTAMP are the stored text the driver answers, under any zone the process runs in", () => {
    // Under `dateStrings` the driver writes the stored value with all four fractional digits, a year below 100 and a
    // wall time in a daylight saving gap of the process's zone included (MEASURED 2026-12-12, node-firebird 2.27.0).
    for (const zone of ["UTC", "Europe/Istanbul", "America/New_York", "Asia/Kolkata"]) {
      inZone(zone, () => {
        const stored = ["2024-07-15", "23:59:58.1250", "2024-07-15 12:34:56.7890", "0099-03-01 01:02:03.4567"];
        expect(
          cellsOf(stored, [
            column(C.SQL_TYPE_DATE),
            column(C.SQL_TYPE_TIME),
            column(C.SQL_TIMESTAMP),
            column(C.SQL_TIMESTAMP),
          ]),
        ).toEqual(stored);
        expect(cellsOf(["2015-03-29 03:30:00.0000"], [column(C.SQL_TIMESTAMP)])).toEqual(["2015-03-29 03:30:00.0000"]);
      });
    }
  });

  test("a zoneless value the driver answered as a Date is refused, naming its column", () => {
    for (const type of [C.SQL_TYPE_DATE, C.SQL_TYPE_TIME, C.SQL_TIMESTAMP]) {
      expect(() => cellsOf([new Date(0)], [column(type, { alias: "AT" })])).toThrow(
        new QueryError(
          `node-firebird answered the ${columnTypeName(column(type))} in column AT as a Date, not as its stored text: the driver is not reading zoneless values under dateStrings.`,
        ),
      );
    }
  });

  test("a TIMESTAMP WITH TIME ZONE is its instant, and a TIME WITH TIME ZONE its UTC time with the zone written", () => {
    const instant = new Date(Date.UTC(2024, 6, 15, 9, 34, 56, 789));
    inZone("Europe/Istanbul", () => {
      expect(
        cellsOf(
          [instant, new Date(Date.UTC(1970, 0, 1, 21, 5, 0, 40))],
          [column(C.SQL_TIMESTAMP_TZ), column(C.SQL_TIME_TZ_EX)],
        ),
      ).toEqual([instant, "21:05:00.040 +00:00"]);
    });
  });

  test("a null of any type is null, and the other types are the driver's own value", () => {
    const bytes = Buffer.from([0, 1, 255]);
    expect(
      cellsOf(
        [null, null, true, 1.5, "text", bytes, "a text BLOB"],
        [
          column(C.SQL_TIMESTAMP),
          column(C.SQL_LONG, { scale: -2 }),
          column(C.SQL_BOOLEAN),
          column(C.SQL_DOUBLE),
          column(C.SQL_VARYING),
          column(C.SQL_BLOB),
          column(C.SQL_BLOB, { subType: 1 }),
        ],
      ),
    ).toEqual([null, null, true, 1.5, "text", bytes, "a text BLOB"]);
  });
});
