/** What a target's typed values become: exact numbers, bounded JSON, and a refusal that never quotes the value. */
import { describe, expect, test } from "bun:test";
import { Budget, TooManyParts } from "../../src/budget";
import { MAX_PARTS } from "../../src/constants";
import { cellText, isEntryList, isNumber, isObject, jsonText, parseTargetJson, readValue } from "../../src/values";

const json = (text: string) => parseTargetJson(Buffer.from(text), new Budget());
const text = (value: Parameters<typeof readValue>[0]) => {
  const read = readValue(value, new Budget());
  return read.json === undefined ? undefined : cellText(read.json);
};

describe("JSON of a target", () => {
  test("numbers keep every digit the target wrote", () => {
    const written = '{"counter":18446744073709551615,"low":-9223372036854775808,"rate":1.10,"list":[1e3,0.30]}';
    expect(cellText(json(written))).toBe(written);
  });

  test("an array of objects is a list's entries, and a number is no object", () => {
    expect(isEntryList(json('[{"a":1},{"a":2}]'))).toBe(true);
    for (const other of ["[]", "[1]", '[{"a":1},2]', "{}"]) expect(isEntryList(json(other))).toBe(false);
    expect(isObject(json("1"))).toBe(false);
    expect(isNumber(json("1"))).toBe(true);
  });

  test("64 levels are read and 65 are refused, brackets inside texts aside", () => {
    const nested = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;
    expect(cellText(json(nested(64)))).toBe(nested(64));
    expect(() => json(nested(65))).toThrow("nested deeper than 64 levels");
    expect(cellText(json(JSON.stringify(`\\"${"[{".repeat(200)}`)))).toBe(`\\"${"[{".repeat(200)}`);
  });

  test("its values spend from the answer's budget before they are built, whether or not the text parses", () => {
    const spend = (text: string, rest: number) => () => {
      const budget = new Budget();
      budget.spend(MAX_PARTS - rest);
      parseTargetJson(Buffer.from(text), budget);
    };
    // The object, and one for each of its three members; a comma inside a text is none.
    const four = '{"a":1,"b":"x,y","c":null}';
    expect(spend(four, 4)).not.toThrow();
    expect(spend(four, 3)).toThrow(TooManyParts);
    expect(spend("[1,1,1,1,1::::", 3)).toThrow(TooManyParts);
  });

  test("text that does not parse is refused without being quoted", () => {
    for (const bytes of [Buffer.from('{"password": hunter2'), Buffer.from([0x22, 0xff, 0x22])]) {
      let message = "";
      try {
        parseTargetJson(bytes, new Budget());
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toStartWith("it holds a JSON value that");
      expect(message).not.toContain("hunter2");
    }
  });
});

describe("typed values", () => {
  test.each([
    ["string", { value: "string_val", string_val: "Ethernet1/0" }, "Ethernet1/0"],
    ["bool", { value: "bool_val", bool_val: false }, "false"],
    ["int", { value: "int_val", int_val: "-9223372036854775808" }, "-9223372036854775808"],
    ["uint", { value: "uint_val", uint_val: "18446744073709551615" }, "18446744073709551615"],
    ["bytes", { value: "bytes_val", bytes_val: Buffer.from([0, 255]) }, "AP8="],
    ["double", { value: "double_val", double_val: 0.1 }, "0.1"],
    ["float", { value: "float_val", float_val: Math.fround(0.1) }, "0.1"],
    ["float", { value: "float_val", float_val: Math.fround(16_777_217) }, "16777216"],
    ["float", { value: "float_val", float_val: Number.POSITIVE_INFINITY }, "Infinity"],
    ["decimal", { value: "decimal_val", decimal_val: { digits: "-5", precision: 2 } }, "-0.05"],
    [
      "decimal",
      { value: "decimal_val", decimal_val: { digits: "9223372036854775807", precision: 18 } },
      "9.223372036854775807",
    ],
    ["decimal", { value: "decimal_val", decimal_val: { digits: "7", precision: 0 } }, "7"],
    ["json", { value: "json_val", json_val: Buffer.from("[null]") }, "[null]"],
    [
      "leaflist",
      {
        value: "leaflist_val",
        leaflist_val: {
          element: [
            { value: "uint_val", uint_val: "1" },
            { value: "string_val", string_val: "a" },
          ],
        },
      },
      '[1,"a"]',
    ],
  ])("%s", (type, wire, expected) => {
    expect(readValue(wire, new Budget()).type).toBe(type);
    expect(text(wire)).toBe(expected);
  });

  test("a value whose inside has no node names is known by its type alone", () => {
    for (const [member, held] of [
      ["ascii_val", "username admin secret hunter2"],
      ["proto_bytes", Buffer.from("x")],
      ["any_val", { type_url: "x", value: Buffer.from("y") }],
    ] as const) {
      expect(readValue({ value: member, [member]: held }, new Budget())).toEqual({ type: member.replace("_val", "") });
    }
  });

  test("no value, an unknown member and an absurd decimal are refused", () => {
    expect(() => readValue(null, new Budget())).toThrow("an update with no value");
    expect(() => readValue({}, new Budget())).toThrow("an update with no value");
    expect(() => readValue({ value: "new_val", new_val: 1 }, new Budget())).toThrow("a type gNMI 0.10 does not define");
    const huge = { value: "decimal_val", decimal_val: { digits: "1", precision: 4_294_967_295 } };
    expect(() => readValue(huge, new Budget())).toThrow("more than 18 fraction digits");
  });
});

describe("a value as indented text", () => {
  const parsed = (text: string) => parseTargetJson(Buffer.from(text), new Budget());

  test.each([
    '{"a":18446744073709551615,"b":[1.10,[],{},null,true],"__proto__":{"c\\n":"\\u0001\\ud83d\\ude00"},"1":"x"}',
    "[]",
    "{}",
    "7",
    '"x"',
  ])("%s is what JSON.stringify writes", (text) => {
    expect(jsonText(parsed(text), 1_000)).toBe(JSON.stringify(parsed(text), null, 2));
  });

  test("stops once it is past the limit, with the same start", () => {
    const value = parsed(`{"a":[${"1,".repeat(10_000)}1],"b":"${"x".repeat(10_000)}"}`);
    const whole = JSON.stringify(value, null, 2);
    for (const limit of [1, 50, 75_000]) {
      const text = jsonText(value, limit);
      expect(text.length).toBeGreaterThan(limit);
      expect(text.length).toBeLessThan(limit + 20_000);
      expect(whole.startsWith(text.slice(0, limit))).toBe(true);
    }
  });
});
