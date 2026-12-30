/** JSON read where it lies: the same values a parser reads, with the numbers it would change kept as their digits. */
import { describe, expect, test } from "bun:test";
import { compactRecord } from "@libredb/provider-sdk/values";
import { itemsOf, membersOf, scalarOf, valueOf } from "../../src/json-text";

test.each([
  '{"a":1,"b":[true,false,null],"c":{"d":"e"}}',
  ' { "a" : [ ] , "b" : { } , "" : [ [ ] , { "x" : [ 1 , 2 ] } ] } ',
  '["\\"]}", "\\\\", "\\u00e9\\n", "a,b", "{"]',
  '{"__proto__":1,"constructor":{"1000":1}}',
  "[-1.5,0,1e3,2.50,-0.0]",
  "[]",
  "{}",
])("%s", (text) => {
  expect(JSON.stringify(valueOf(text, compactRecord))).toBe(JSON.stringify(JSON.parse(text)));
});

test.each([
  ["9007199254740991", 9_007_199_254_740_991],
  ["9007199254740993", "9007199254740993"],
  ["9223372036854775807", "9223372036854775807"],
  ["-9223372036854775808", "-9223372036854775808"],
  ["123456789012345678.12", "123456789012345678.12"],
  ["1.0E7", 10_000_000],
  ["19.90", 19.9],
  ["0.1", 0.1],
  ["1e400", "1e400"],
  ['"9223372036854775807"', "9223372036854775807"],
  ["true", true],
  ["null", null],
])("%s is %j", (text, value) => {
  expect(scalarOf(text)).toBe(value);
  expect(valueOf(`[${text}]`, compactRecord)).toEqual([value]);
});

test("the members and the items are found where they stand", () => {
  const text = ' {"a" : "x}" , "b\\"" : [1, {"c": 2}] }';
  expect(Array.from(membersOf(text, 0), ({ key, from, to }) => [key, text.slice(from, to)])).toEqual([
    ["a", '"x}"'],
    ['b"', '[1, {"c": 2}]'],
  ]);
  expect(Array.from(itemsOf(' [ 1 , "]" ,[ ] ] ', 0), ({ from, to }) => [from, to])).toEqual([
    [3, 4],
    [7, 10],
    [12, 15],
  ]);
});

test("an object is what is made of its members, at every depth", () => {
  const keys = (members: readonly (readonly [string, unknown])[]) => members.map(([key, value]) => [key, value]);
  expect(valueOf('{"x":1,"a":[{"x":{},"b":2}]}', keys)).toEqual([
    ["x", 1],
    [
      "a",
      [
        [
          ["x", []],
          ["b", 2],
        ],
      ],
    ],
  ]);
});

describe("what is no JSON is found", () => {
  test.each([
    "",
    "{",
    "[1",
    "[1,]",
    "[,1]",
    "[1 2]",
    '{"a"}',
    '{"a":}',
    '{"a":1,}',
    "{a:1}",
    '["a]',
    "[01]",
    "[1.]",
    "[+1]",
    "[nul]",
    "[truefalse]",
    "[1]x",
    "[NaN]",
    "[1x]",
    "1x",
    '{"a":1.5.2}',
    '["\n"]',
    "[1}",
    '{"a":1]',
  ])("%j", (text) => {
    expect(() => valueOf(text, compactRecord)).toThrow(SyntaxError);
    expect(() => JSON.parse(text)).toThrow(SyntaxError);
  });
});

test("a value of 200 levels in 8 MB is read once and not once a level", () => {
  const text = `${"[".repeat(199)}"${"x".repeat(8 * 1_048_576)}"${"]".repeat(199)}`;
  const started = performance.now();
  valueOf(text, compactRecord);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("very many documents whose member's name is a number take little more memory than others", async () => {
  // Made member by member, they do not fit the child, and would take their memory from this process.
  const { outputs } = await Bun.build({
    entrypoints: [`${import.meta.dir}/../helpers/number-key-maps.ts`],
    target: "node",
  });
  const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-"], {
    stdin: outputs[0]!,
    stderr: "ignore",
    timeout: 20_000,
  });
  expect(await new Response(child.stdout).text()).toBe('{"documents":20000,"last":{"1000":1000}}');
});
