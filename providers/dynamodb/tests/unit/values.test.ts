/** What each attribute value becomes as a cell, and which documents keep their text because a number lost digits. */
import { describe, expect, test } from "bun:test";
import { cellOf as cell } from "../../src/values";
import { capturedBody } from "../helpers/captures";

const cellOf = (wire: unknown, attribute = "a") => cell(wire, attribute);
const value = (wire: unknown) => cellOf(wire).value;

describe("a value's type decides its cell", () => {
  test.each<[string, unknown, unknown]>([
    ["a text", { S: 'é \u0001 "q" \u{1f600}' }, 'é \u0001 "q" \u{1f600}'],
    ["an empty text", { S: "" }, ""],
    ["a number", { N: "19.90" }, 19.9],
    ["a number past the safe range", { N: "9007199254740993" }, "9007199254740993"],
    ["38 digits", { N: "12345678901234567890123456789012345678" }, "12345678901234567890123456789012345678"],
    ["the smallest", { N: "1E-130" }, 1e-130],
    [
      "the largest",
      { N: "9.9999999999999999999999999999999999999E+125" },
      "9.9999999999999999999999999999999999999E+125",
    ],
    ["no number at all", { N: "x" }, "x"],
    ["true", { BOOL: true }, true],
    ["false", { BOOL: false }, false],
    ["true as one server writes it", { BOOL: "true" }, true],
    ["false as one server writes it", { BOOL: "false" }, false],
    ["null", { NULL: true }, null],
    ["a set of texts", { SS: ["b", "a"] }, ["b", "a"]],
    ["a set of numbers", { NS: ["3", "9007199254740993"] }, [3, "9007199254740993"]],
    ["a set of binaries", { BS: ["AQ==", "Ag=="] }, ["AQ==", "Ag=="]],
    ["an empty map", { M: {} }, {}],
    [
      "a list",
      { L: [{ N: "1" }, { S: "two" }, { NULL: true }, { B: "AQ==" }, { SS: ["a"] }] },
      [1, "two", null, "AQ==", ["a"]],
    ],
  ])("%s", (_what, wire, cell) => {
    expect(value(wire)).toEqual(cell);
    expect(cellOf(wire).text).toBeUndefined();
  });

  test("a binary is its bytes", () => {
    expect(value({ B: "AAEC/w==" })).toEqual(Buffer.from([0, 1, 2, 255]));
  });
});

test.each(["!!", "AQ", "AR==", "A-_=", "AQ==\n"])(
  "a binary that is not base64 is the text the server sent, wherever it stands: %j",
  (sent) => {
    expect(cellOf({ B: sent })).toEqual({ value: sent });
    expect(cellOf({ BS: ["AQ==", sent] })).toEqual({ value: ["AQ==", sent] });
    expect(cellOf({ L: [{ B: sent }] })).toEqual({ value: [sent] });
    expect(cellOf({ M: { a: { B: sent }, b: { BS: [sent] } } })).toEqual({ value: { a: sent, b: [sent] } });
  },
);

test("a document keeps its text only where a number of it lost digits", () => {
  expect(cellOf({ M: { a: { N: "1.50" }, big: { N: "9007199254740993" }, x: { NS: ["1"] } } })).toEqual({
    value: { a: 1.5, big: 9007199254740992, x: [1] },
    text: '{"a":1.50,"big":9007199254740993,"x":[1]}',
  });
  expect(cellOf({ L: [{ M: { a: { N: "1" } } }] })).toEqual({ value: [{ a: 1 }] });
  // A server's number that JSON has no spelling for stays a text inside a document too.
  expect(value({ L: [{ N: "NaN" }, { N: "+1" }, { N: "" }] })).toEqual(["NaN", "+1", ""]);
});

test("a member named like a prototype is a member", () => {
  const document = value({ M: JSON.parse('{"__proto__": {"S": "own"}, "constructor": {"N": "1"}}') }) as object;
  expect(Object.keys(document)).toEqual(["__proto__", "constructor"]);
  expect(Object.getPrototypeOf(document)).toBe(Object.prototype);
});

test("32 levels, the deepest an item nests, are read", () => {
  let wire: unknown = { S: "deep" };
  for (let level = 0; level < 32; level += 1) wire = level % 2 === 0 ? { L: [wire] } : { M: { a: wire } };
  expect(JSON.stringify(value(wire))).toContain('"deep"');
});

describe("a value whose type or shape the API does not have", () => {
  test.each([
    '{"FOO":"x"}',
    '{"constructor":"x"}',
    '{"__proto__":"x"}',
    '{"__proto__":{"S":"own"},"S":"a"}',
    '{"S":"a","N":"1"}',
    "{}",
    '{"S":null}',
    '{"BOOL":"x"}',
    '{"SS":"a"}',
    '{"SS":["a",null]}',
    '{"BS":[true]}',
    '{"NS":[["1"]]}',
    '{"M":[]}',
    '{"M":"a"}',
    '{"L":{}}',
    '{"FOO":{"N":"9007199254740993"}}',
    "[]",
    '["a"]',
    '"text"',
    "true",
    "null",
  ])("is its JSON as the server sent it, at the top and inside a document: %s", (sent) => {
    const wire: unknown = JSON.parse(sent);
    const shown = (cell: unknown) => JSON.stringify(cellOf(cell));
    expect(shown(wire)).toBe(`{"value":${sent}}`);
    expect(shown({ M: { a: wire, b: { S: "beside" } } })).toBe(`{"value":{"a":${sent},"b":"beside"}}`);
    expect(shown({ L: [{ S: "beside" }, { M: { a: wire } }] })).toBe(`{"value":["beside",{"a":${sent}}]}`);
  });

  test.each([
    '{"N":5}',
    '{"S":5}',
    '{"B":5}',
    '{"BOOL":1}',
    '{"NS":[1,2]}',
    '{"NS":["1",2]}',
    '{"SS":[1]}',
    '{"BS":[1]}',
    '{"FOO":{"a":[{"b":1}]}}',
    '{"__proto__":1}',
    '{"M":{"a":5}}',
    "5",
  ])("is refused where it holds a bare number, whose digits may be lost: %s", (sent) => {
    const wire: unknown = JSON.parse(sent);
    for (const cell of [wire, { M: { a: wire } }, { L: [wire] }]) {
      expect(() => cellOf(cell, "odd\n")).toThrow(
        expect.objectContaining({
          kind: "query",
          message:
            "The attribute odd\\u000a holds a number that the server did not write as a text, so digits of it may be lost. Name the other attributes in ProjectionExpression, or in the SELECT list.",
        }),
      );
    }
  });
});

test.each(["local", "scylla"] as const)("every type as the %s server answers it", (server) => {
  const { Items } = capturedBody(server, "Scan", { TableName: "types", ReturnConsumedCapacity: "TOTAL", Limit: 501 });
  const item = (Items as Record<string, unknown>[]).find(({ id }) => Bun.deepEquals(id, { S: "all" }));
  const cells = Object.fromEntries(Object.entries(item ?? {}).map(([name, wire]) => [name, value(wire)]));
  expect(Object.keys(cells)).toHaveLength(19);
  expect(cells).toMatchObject({
    s: 'é \u0001 "q" \u{1f600}',
    empty: "",
    n38: "12345678901234567890123456789012345678",
    dec: "0.12345678901234567890123456789012345678",
    neg: -1.5,
    unsafe: "9007199254740993",
    b: Buffer.from([0, 1, 2, 255]),
    yes: true,
    nul: null,
    l: [1, "two", null],
    "a.b": "dotted name",
  });
  expect(cells.m).toMatchObject({ a: 1, deep: { x: ["y", "AQ=="] } });
  expect((cells.ss as string[]).toSorted()).toEqual(["a", "b"]);
});
