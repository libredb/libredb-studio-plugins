/** How a cell arrives, for each type the server names: that nothing is rounded and nothing is dropped in silence. */
import { expect, test } from "bun:test";
import { isRawNumber } from "@libredb/provider-sdk/values";
import { parsed } from "../../src/answer";
import { columnsOf, convertersOf, placesOfText } from "../../src/values";

/** What a cell of `type` written as `json` is shown as. */
function shown(type: string, json: string): unknown {
  const [convert] = convertersOf([{ name: "v", type }]);
  return convert?.((parsed(`[${json}]`) as unknown[])[0]);
}

test.each([
  ["Int8", "-128", -128],
  ["UInt32", "4294967295", 4_294_967_295],
  ["Int64", "9007199254740991", 9_007_199_254_740_991],
  ["Int64", "9007199254740993", "9007199254740993"],
  ["Int64", "-9223372036854775808", "-9223372036854775808"],
  ["UInt64", "18446744073709551615", "18446744073709551615"],
  ["Float64", "1e-320", 1e-320],
  ["Float64", "1e+300", 1e300],
  ["Float64", "1.7976931348623157e308", 1.797_693_134_862_315_7e308],
  ["Float64", "null", null],
  ["Float64", "-0.0", -0],
  ["Float32", "0.10000000149011612", 0.100_000_001_490_116_12],
  ["Boolean", "true", true],
  ["TimestampMillisecond", "1.5", 1.5],
  ["DurationSecond", "2.5", 2.5],
  ["String", '"a\\nb"', "a\nb"],
  ["Decimal(38, 10)", '"1234567890123456789012345678.0123456789"', "1234567890123456789012345678.0123456789"],
  ["Null", "null", null],
  ["Later", "9007199254740993", "9007199254740993"],
  ["Later", "[1]", [1]],
])("%s %s", (type, json, cell) => {
  expect(shown(type, json)).toEqual(cell);
});

test("a number below zero and near it keeps its sign", () => {
  expect(Object.is(shown("Float64", "-0.0"), -0)).toBe(true);
});

test("a document keeps every digit, in lists and members", () => {
  const document = '{"a":1,"b":[1,2.5,9007199254740993],"c":{"d":null},"2024":-9007199254740993}';
  for (const type of ["Json", "List", "Struct", "Map"]) {
    const cell = shown(type, document) as { b: unknown[] };
    expect(cell).toEqual({ a: 1, b: [1, 2.5, "9007199254740993"], c: { d: null }, 2024: "-9007199254740993" } as never);
    expect(cell.b.some(isRawNumber)).toBe(false);
  }
  expect([shown("Json", '"x"'), shown("Json", "5"), shown("Json", "null")]).toEqual(["x", 5, null]);
});

test("a binary value is its digits, a vector too, and a very long one says how long it is", () => {
  expect(shown("Binary", "[0,255,16]")).toBe("0x00ff10");
  expect(shown("Binary", "[]")).toBe("0x");
  expect(shown("Binary", "null")).toBeNull();
  expect(shown("Vector(1)", "[0,0,128,63]")).toBe("0x0000803f");
  expect(shown("Binary", "[1,256]")).toEqual([1, 256]);
  const count = 524_289;
  const [convert] = convertersOf([{ name: "v", type: "Binary" }]);
  const cut = `0x${"07".repeat(524_288)}... (524,289 bytes)`;
  const long = Array.from({ length: count }, () => 7);
  expect(convert?.(long) === cut).toBe(true);
  // A list with very many items comes as its text.
  expect(convert?.(JSON.stringify(long)) === cut).toBe(true);
  expect(convert?.("[1,20,255]")).toBe("0x0114ff");
});

test("only the text of documents is told as text", () => {
  const columns = [
    { name: "a", type: "Binary" },
    { name: "b", type: "Json" },
    { name: "c", type: "Vector(3)" },
  ];
  expect([...placesOfText(columns, new Set([0, 1, 2]))]).toEqual([1]);
});

test("two columns of one name are told apart, and a type is the server's word", () => {
  const [first, second] = columnsOf([
    { name: "a", type: "Int64" },
    { name: "a", type: "TimestampMillisecond" },
  ]);
  expect(first).toEqual({ name: "a", type: "Int64" });
  expect(second?.name).not.toBe("a");
  expect(second?.type).toBe("TimestampMillisecond");
});
