/** The types as the editor shows them, what a cell of each becomes, and what is told of one that shows less. */
import { describe, expect, test } from "bun:test";
import type { HeadColumn } from "../../src/answers";
import { noticeOf, readersOf, typeWord } from "../../src/values";

const FORMATS = { numericCharacters: ".,", datetimeFormat: "YYYY-MM-DD HH24:MI:SS.FF6" };

test.each<readonly [Omit<HeadColumn, "name">, string]>([
  [{ type: "BOOLEAN" }, "BOOLEAN"],
  [{ type: "CHAR", size: 3 }, "CHAR(3)"],
  [{ type: "VARCHAR", size: 2_000_000 }, "VARCHAR(2000000)"],
  [{ type: "DECIMAL", precision: 36, scale: 0 }, "DECIMAL(36,0)"],
  [{ type: "DOUBLE" }, "DOUBLE"],
  [{ type: "DATE", size: 4 }, "DATE"],
  [{ type: "TIMESTAMP", precision: 9 }, "TIMESTAMP(9)"],
  [{ type: "TIMESTAMP", size: 16 }, "TIMESTAMP"],
  [{ type: "TIMESTAMP WITH LOCAL TIME ZONE", precision: 3 }, "TIMESTAMP(3) WITH LOCAL TIME ZONE"],
  [{ type: "INTERVAL DAY TO SECOND", precision: 2 }, "INTERVAL DAY TO SECOND"],
  [{ type: "INTERVAL YEAR TO MONTH", precision: 2 }, "INTERVAL YEAR TO MONTH"],
  [{ type: "GEOMETRY", srid: 0 }, "GEOMETRY"],
  [{ type: "GEOMETRY", srid: 4326 }, "GEOMETRY(4326)"],
  [{ type: "HASHTYPE", size: 32 }, "HASHTYPE"],
  [{ type: "SOMETHING", size: 5 }, "SOMETHING"],
])("%j is shown as %s", (column, word) => {
  expect(typeWord({ name: "C", ...column })).toBe(word);
});

describe("a cell", () => {
  const read = (type: string, text: string, isNumber: boolean, numericCharacters = ".,") =>
    readersOf([{ name: "C", type }], { numericCharacters })[0]!(text, isNumber);

  test("is a number only where that keeps every digit", () => {
    expect(read("DECIMAL", "42", true)).toBe(42);
    expect(read("DECIMAL", "9007199254740991", true)).toBe(9_007_199_254_740_991);
    expect(read("DECIMAL", "9007199254740993", true)).toBe("9007199254740993");
    expect(read("DECIMAL", "-999999999999999999", true)).toBe("-999999999999999999");
    expect(read("DECIMAL", "1.50", false)).toBe("1.50");
    expect(Object.is(read("DECIMAL", "-0", true), 0)).toBe(true);
  });

  test("of a DOUBLE is a number", () => {
    expect(read("DOUBLE", "1.5e22", true)).toBe(1.5e22);
    expect(read("DOUBLE", "0.1", true)).toBe(0.1);
  });

  test("with a decimal comma gets a point, in a column of numbers alone", () => {
    expect(read("DECIMAL", "-1234,50", false, ",.")).toBe("-1234.50");
    expect(read("DECIMAL", "12", true, ",.")).toBe(12);
    expect(read("VARCHAR", "1,50", false, ",.")).toBe("1,50");
    expect(read("DECIMAL", "1.50", false, "")).toBe("1.50");
  });
});

describe("a notice", () => {
  const notice = (column: Omit<HeadColumn, "name">, datetimeFormat = FORMATS.datetimeFormat) =>
    noticeOf({ name: "TS", ...column }, "TS (2)", { ...FORMATS, datetimeFormat });

  test("reads the digits of a format in small letters, which the server takes as well", () => {
    expect(notice({ type: "TIMESTAMP", precision: 3 }, "yyyy-mm-dd hh24:mi:ss.ff3")).toBeUndefined();
    expect(notice({ type: "TIMESTAMP", precision: 4 }, "yyyy-mm-dd hh24:mi:ss.ff3")).toContain("shows 3.");
  });

  test("says where a time has more digits than the session shows", () => {
    expect(notice({ type: "TIMESTAMP", precision: 9 })).toBe(
      "TS (2) keeps 9 digits of a second and the session's format shows 6. Use TO_CHAR(TS (2), 'YYYY-MM-DD HH24:MI:SS.FF9') to see all.",
    );
    expect(notice({ type: "TIMESTAMP WITH LOCAL TIME ZONE", precision: 3 }, "YYYY-MM-DD")).toContain("shows 0");
    for (const precision of [0, 3, 6]) expect(notice({ type: "TIMESTAMP", precision })).toBeUndefined();
    expect(notice({ type: "TIMESTAMP" })).toBeUndefined();
    expect(notice({ type: "TIMESTAMP", precision: 9 }, "")).toBeUndefined();
    expect(notice({ type: "DECIMAL", precision: 18 })).toBeUndefined();
  });

  test("names a type the package does not know", () => {
    expect(notice({ type: "SOMETHING" })).toBe(
      "TS (2) is of the type SOMETHING, which this package does not know, so it shows the server's text.",
    );
  });
});
