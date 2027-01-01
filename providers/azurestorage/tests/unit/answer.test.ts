/** The bound before a parse, the digits a parse keeps, and the form of the table service's answer. */
import { describe, expect, test } from "bun:test";
import { listedObjects } from "../../src/answer";
import { CAPTURES } from "../helpers/captures";

const NONE = "The server's answer is not one of Azure's table service. Check Host and Port.";

test("the list an answer holds is read, its whole numbers with all their digits", () => {
  expect(listedObjects(CAPTURES.tables.body as string)).toEqual(
    ["emptytable", "orders", "sparse", "types"].map((TableName) => ({ TableName })),
  );
  expect(listedObjects('{"value":[{"a":9007199254740993,"b":9007199254740991,"c":1.5}]}')).toEqual([
    { a: "9007199254740993", b: 9_007_199_254_740_991, c: 1.5 },
  ]);
});

describe("what a parse may cost", () => {
  test("a million parts are parsed, an entity counted with its comma, and more are not", () => {
    const entities = (count: number) => `{"value":[${Array(count).fill("{}").join()}]}`;
    expect(listedObjects(entities(499_999))).toHaveLength(499_999);
    expect(() => listedObjects(entities(500_001))).toThrow(
      "The answer holds more than 1,000,000 values, the most one request may take. Set a smaller limit, or name the properties in select.",
    );
  });

  test("an answer nested deeper than an entity is is none of the service", () => {
    expect(() => listedObjects(`{"value":[${"[".repeat(20)}${"]".repeat(20)}]}`)).toThrow(NONE);
  });
});

test.each(["", "<xml/>", "[]", "{}", '{"value":{}}', '{"value":[1]}', '{"value":[[]]}', '{"value":[null]}', "null"])(
  "%j is none of the table service",
  (text) => {
    expect(() => listedObjects(text)).toThrow(NONE);
  },
);

test("an object of more members than an entity can have is none of the service", () => {
  const withMembers = (count: number) =>
    JSON.stringify({ value: [Object.fromEntries(Array.from({ length: count }, (_, at) => [`k${at}`, 1]))] });
  expect(listedObjects(withMembers(2_048))).toHaveLength(1);
  expect(() => listedObjects(withMembers(2_049))).toThrow("not one of Azure's table service");
});
