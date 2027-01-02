/** How a cell arrives: the name of its type, a time written out, and every digit of a number. */
import { describe, expect, test } from "bun:test";
import { parseExact } from "@libredb/provider-sdk/values";
import { withDeepAsText, withDigitsAsText } from "../../src/deep";
import { WRITTEN } from "../../src/times";
import { columnsOf, convertersOf, numericPlaces, typeName } from "../../src/values";

const convert = (type: unknown, json: string): unknown => convertersOf([{ name: "a", type }])[0]!(parseExact(json));

test("a type has the name of the server's catalog, a list with one ending for each list", () => {
  expect([3, 4, 9, 11, 12, 22, 24].map(typeName)).toEqual([
    ...["boolean", "text", "integer", "timestamp with time zone", "object", "numeric", "date"],
  ]);
  expect([[100, 10], [100, [100, 4]], 999, null, [1, 2]].map(typeName)).toEqual([
    ...["bigint_array", "text_array_array", "type 999", "type -1", "type -1"],
  ]);
});

test("two columns of a name, and one of a name JavaScript keeps, are told apart", () => {
  const named = (name: string) => ({ name, type: 9 });
  expect(columnsOf(["a", "a", "__proto__"].map(named)).map(({ name }) => name)).toEqual(["a", "a (2)", "__proto__"]);
});

describe("a number", () => {
  test.each<[unknown, string, unknown]>([
    [10, "9007199254740993", "9007199254740993"],
    [10, "-9223372036854775808", "-9223372036854775808"],
    [10, "42", 42],
    [6, "0.1", 0.1],
    [6, "1.7976931348623157E308", 1.7976931348623157e308],
    [7, "3.4028235E38", 3.4028235e38],
    [7, '"NaN"', "NaN"],
    [6, '"-Infinity"', "-Infinity"],
    [[100, 6], "[1.50, null]", [1.5, null]],
    [[100, 10], "[9007199254740993, 1]", ["9007199254740993", 1]],
    [12, '{"a": 9007199254740993, "b": {"c": [1]}}', { a: "9007199254740993", b: { c: [1] } }],
  ])("of type %j, %s", (type, json, cell) => {
    expect(convert(type, json)).toEqual(cell);
  });
});

describe("a time", () => {
  test.each<[unknown, string, unknown]>([
    [11, "1709210096789", "2024-02-29T12:34:56.789Z"],
    [11, "-1", "1969-12-31T23:59:59.999Z"],
    [11, "-62135596800000", "0001-01-01T00:00:00.000Z"],
    // The server takes years beyond those of a calendar of JavaScript's, and one that is out stays its number.
    [11, "9223372036854775807", "9223372036854775807"],
    [11, "8640000000000001", 8_640_000_000_000_001],
    [11, "1.5", 1.5],
    [11, "null", null],
    [15, "1709210096789", "2024-02-29T12:34:56.789"],
    [24, "1709164800000", "2024-02-29"],
    [24, "-62198755200000", "-000001-01-01"],
    [20, "[45296789000, 7200]", "12:34:56.789+02:00"],
    [20, "[0, 0]", "00:00:00+00:00"],
    [20, "[86399999999, -12600]", "23:59:59.999999-03:30"],
    [20, "[1, 3661]", "00:00:00.000001+01:01:01"],
    [20, "[86400000000, 0]", [86_400_000_000, 0]],
    [20, "[-1, 0]", [-1, 0]],
    [20, "[1]", [1]],
    [20, "null", null],
    [[100, 11], "[0, null]", ["1970-01-01T00:00:00.000Z", null]],
    [[100, 20], "[[0, 0], null]", ["00:00:00+00:00", null]],
    [[100, 11], '"a list that stayed a text"', "a list that stayed a text"],
  ])("of type %j, %s", (type, json, cell) => {
    expect(convert(type, json)).toEqual(cell);
  });

  test("is written for the types that have one alone", () => {
    expect(Object.keys(WRITTEN)).toEqual(["11", "15", "20", "24"]);
  });
});

describe("a numeric keeps the digits it came with", () => {
  const head = [22, 9, [100, 22], 4].map((type, at) => ({ name: `c${at}`, type }));

  test("in its own columns alone", () => {
    expect([...numericPlaces(head)]).toEqual([0, 2]);
    const rows = '[[1.10,1.10,[2.00,null],"3.00"],[-1E-7,2,[],"a\\"1,2"],[null,0,null,null]]';
    expect(withDigitsAsText(rows, new Set([0, 2]))).toBe(
      '[["1.10",1.10,["2.00",null],"3.00"],["-1E-7",2,[],"a\\"1,2"],[null,0,null,null]]',
    );
  });
});

describe("a document too deep for a cell", () => {
  const nested = (levels: number): string => `${'{"a":'.repeat(levels)}1${"}".repeat(levels)}`;

  test("is the text the server wrote, and its neighbours are not", () => {
    const places = new Set<number>();
    const deep = nested(300);
    const rows = `[[1,${deep},"[[{"],[2,{"a":[1,2]},"\\"]"]]`;
    expect(JSON.parse(withDeepAsText(rows, places))).toEqual([
      [1, deep, "[[{"],
      [2, { a: [1, 2] }, '"]'],
    ]);
    expect([...places]).toEqual([1]);
  });

  test("one that fits stays a value", () => {
    const places = new Set<number>();
    const rows = `[[${nested(200)}]]`;
    expect(withDeepAsText(rows, places)).toBe(rows);
    expect(places.size).toBe(0);
  });
});
