/**
 * The exact reader of a JSON answer: what it counts before a parse, that its parse answers what one with a reviver
 * answers, number for number, and that it takes a fraction of that one's memory.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { doubleKeepsDigits, isRawNumber, jsonSize, numbersAsTexts, parseExact } from "@libredb/provider-sdk/values";

const BOUNDS = { parts: 1_000_000, depth: 100 };
const LARGE = "9007199254740993";

/** The parse with a reviver, which the reader answers the same as. */
function withReviver(text: string): unknown {
  const raw = JSON as unknown as {
    rawJSON(literal: string): unknown;
    parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown;
  };
  return raw.parse(text, (_key, value, { source }) => {
    if (typeof value !== "number" || source === undefined) return value;
    const holds = /^-?\d+$/.test(source) ? Number.isSafeInteger(value) : doubleKeepsDigits(source);
    return holds ? value : raw.rawJSON(source);
  });
}

/** `value` with what tells two parses apart: each name in its order, a kept number from a text, and `-0` from `0`. */
function told(value: unknown): unknown {
  if (isRawNumber(value)) return ["kept", value.rawJSON];
  if (Object.is(value, -0)) return ["minus zero"];
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return ["list", ...value.map(told)];
  return ["object", ...Object.keys(value).map((name) => [name, told((value as Record<string, unknown>)[name])])];
}

describe("jsonSize", () => {
  test.each([
    { text: "1", parts: 0 },
    { text: "[]", parts: 1 },
    { text: "[1,2,3]", parts: 3 },
    { text: '{"a":[1,{"b":2}],"c":3}', parts: 5 },
    { text: '["[,{", "\\"[,", "\\\\", 1]', parts: 4 },
    { text: '["\\\\\\"[[[,", "\\\\\\\\", 1]', parts: 3 },
  ])("counts the commas and the brackets that open outside strings: $text", ({ text, parts }) => {
    expect(jsonSize(text, BOUNDS)).toMatchObject({ parts, over: undefined });
  });

  test.each([
    { text: '{"34":1}', parts: 10 },
    { text: '{"0" : 1}', parts: 10 },
    { text: '{"34":1,"35":2,"a":3}', parts: 12 },
    { text: '{"a":1,"34":2}', parts: 11 },
    { text: '{"34":{"35":1}}', parts: 20 },
    { text: '[{"34":1},{"34":1}]', parts: 22 },
    { text: '{"\\u0033\\u0034":1}', parts: 10 },
    { text: '{"3\\u0034":1}', parts: 10 },
    { text: '{"1\\u0030":1}', parts: 10 },
    { text: `{"\\u0034${"\\u0032".repeat(9)}":1}`, parts: 10 },
    { text: '{"34"\t\n\r :1}', parts: 10 },
    { text: '{"4294967294":1}', parts: 10 },
  ])("counts an object with a member named by a number as ten: $text", ({ text, parts }) => {
    expect(jsonSize(text, BOUNDS)).toMatchObject({ parts, over: undefined });
  });

  test.each([
    { text: '{"034":1}', parts: 1 },
    { text: '{"-1":1}', parts: 1 },
    { text: '{"2024-12-30":1}', parts: 1 },
    { text: '{"4294967295":1}', parts: 1 },
    { text: '{"12345678901":1}', parts: 1 },
    { text: '{"":1}', parts: 1 },
    { text: '{"a":"34"}', parts: 1 },
    { text: '["34","35"]', parts: 2 },
    { text: '{"\\n34":1}', parts: 1 },
    { text: `{"${"\\u0033".repeat(11)}":1}`, parts: 1 },
  ])("counts one with other names as one: $text", ({ text, parts }) => {
    expect(jsonSize(text, BOUNDS)).toMatchObject({ parts, over: undefined });
  });

  test("says which bound a text is past, and reads no further", () => {
    expect(jsonSize("[1,2,3]", { parts: 3, depth: 1 })).toMatchObject({ parts: 3, over: undefined });
    expect(jsonSize("[1,2,3,4,5,6]", { parts: 3, depth: 1 })).toMatchObject({ parts: 4, over: "parts" });
    expect(jsonSize('{"34":1}', { parts: 9, depth: 1 })).toMatchObject({ parts: 10, over: "parts" });
    expect(jsonSize("[[1]]", { parts: 9, depth: 2 })).toMatchObject({ parts: 2, over: undefined });
    expect(jsonSize("[[[1]],[[1]]]", { parts: 9, depth: 2 })).toMatchObject({ parts: 3, over: "depth" });
    expect(jsonSize("[[[1]]]", { parts: 2, depth: 2 })).toMatchObject({ parts: 3, over: "parts" });
    expect(jsonSize("[[1],[1],[1]]", { parts: 9, depth: 2 })).toMatchObject({ parts: 6, over: undefined });
    expect(jsonSize('[[1,2,3],{"a":"[{"}]', { parts: 9, depth: 2, containers: 3 })).toMatchObject({
      parts: 6,
      over: undefined,
    });
    expect(jsonSize("[1,2,[],{},[]]", { parts: 9, depth: 2, containers: 3 })).toMatchObject({
      parts: 8,
      over: "containers",
    });
    expect(jsonSize("[1,[],[]]", { parts: 4, depth: 2, containers: 2 })).toMatchObject({ parts: 5, over: "parts" });
    expect(jsonSize("[[[]]]", { parts: 9, depth: 2, containers: 2 })).toMatchObject({ parts: 3, over: "containers" });
    expect(jsonSize('[1,[2],{"3":[4]}]', BOUNDS)).toEqual({ parts: 15, containers: 4, over: undefined });
  });

  test("leaves a text that is cut to the parser", () => {
    for (const text of ['["a', '{"34', '{"34"', "[1,", ']]]}{"34":1}']) {
      expect(jsonSize(text, BOUNDS).over).toBeUndefined();
      expect(() => parseExact(text)).toThrow(SyntaxError);
    }
  });
});

describe("parseExact", () => {
  test.each([
    LARGE,
    `-${LARGE}`,
    "0.1234567890123456789",
    "1e400",
    "-1.5E-400",
    "9007199254740992",
    `[9007199254740992,100000000000000000000,1e20,${LARGE}]`,
    `[${LARGE},"${LARGE}",1,-0,9007199254740991,1.0,1e2,"a"]`,
    `{"a":${LARGE},"b":{"c":[1,${LARGE}]},"${LARGE}":2}`,
    `{"__proto__":${LARGE},"34":${LARGE},"a":{"__proto__":{"b":${LARGE}}}}`,
    `{"a":${LARGE},"a":1,"b":1,"b":${LARGE}}`,
    `{"a":"\\u0039${LARGE}","b":"\\"${LARGE}","c":"\\\\","d":${LARGE}}`,
    ` [ ${LARGE} , { "a" : ${LARGE} } ] `,
    '{"a":[1,2,{"b":null}],"c":true}',
  ])("answers what a parse with a reviver answers: %s", (text) => {
    expect(told(parseExact(text))).toEqual(told(withReviver(text)));
    expect(JSON.stringify(parseExact(text))).toBe(JSON.stringify(withReviver(text)));
  });

  test("answers the same of 5,000 texts made at random", () => {
    let seed = 7;
    const next = (most: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * most);
    };
    const scalars = [
      ...["0", "-0", "1", "1.5", LARGE, `-${LARGE}0`, "0.1234567890123456789", "1e999", "2e-3", "null", "true"],
      ...['""', '"a"', `"${LARGE}"`, '"\\"1"', '"\\\\"', '"\\u0000"', '"é"', '"\u{1f600}"'],
    ];
    const names = ['"a"', '"b"', '"34"', '"1000"', '"__proto__"', `"${LARGE}"`, '"\\u0033"', '""'];
    const text = (levels: number): string => {
      const kind = levels === 0 ? 0 : next(3);
      if (kind === 0) return scalars[next(scalars.length)]!;
      const items = Array.from({ length: next(4) }, () => text(levels - 1));
      if (kind === 1) return `[${items.join(next(2) === 0 ? "," : " , ")}]`;
      return `{${items.map((item) => `${names[next(names.length)]}:${item}`).join(",")}}`;
    };
    for (let made = 0; made < 5_000; made += 1) {
      const one = text(4);
      expect(told(parseExact(one)), one).toEqual(told(withReviver(one)));
    }
  });

  test.each([
    `[0${LARGE}]`,
    `[+${LARGE}]`,
    `[--${LARGE}]`,
    `[${LARGE}.]`,
    `[${LARGE}-1]`,
    `[${LARGE}e]`,
    `[1.2.${LARGE}]`,
    `{${LARGE}:1}`,
    `{${LARGE}:${LARGE}}`,
    `[${LARGE} ${LARGE}]`,
    `[true${LARGE}]`,
    `["a"${LARGE}]`,
    `[${LARGE},]`,
    `{"a":0${LARGE},"a":1}`,
    `[${LARGE}`,
  ])("refuses what is no JSON, a number that would change in it: %s", (text) => {
    expect(() => parseExact(text)).toThrow(SyntaxError);
  });
});

describe("numbersAsTexts", () => {
  test("shows each kept number as its digits, and answers a value without one itself", () => {
    const text = `{"a":[1,${LARGE},{"34":${LARGE},"b":"x"}],"__proto__":${LARGE},"c":{"d":[]}}`;
    const read = parseExact(text) as Record<string, unknown>;
    const shown = numbersAsTexts(read) as Record<string, unknown>;

    expect(JSON.stringify(shown)).toBe(text.replaceAll(LARGE, `"${LARGE}"`));
    expect(Object.keys(shown)).toEqual(["a", "__proto__", "c"]);
    expect(shown.c).toEqual({ d: [] });
    expect(JSON.stringify(read)).toBe(text);
    expect(numbersAsTexts(parseExact(LARGE))).toBe(LARGE);
    for (const value of [null, 1, "a", [1, [2]], { a: { b: 1 } }]) expect(numbersAsTexts(value)).toBe(value);
  });
});

describe("a large answer, read by Node.js with little old space", () => {
  let bundle: Blob;
  beforeAll(async () => {
    const { outputs } = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../helpers/exact-answers.ts")],
      target: "node",
    });
    bundle = outputs[0]!;
  });

  test.each([
    { item: "1", space: "64", last: "1" },
    { item: '{"a":1}', space: "64", last: '{"a":1}' },
    { item: `{"1000":${LARGE}}`, space: "128", last: `{"1000":${LARGE}}` },
    { item: '{"LONG":1}', space: "160", last: `{"${"3".repeat(98)}` },
    { item: `{"id":${LARGE},"t":"TEXT"}`, space: "192", last: `{"id":${LARGE},"t":"${"x".repeat(72)}` },
  ])(
    "takes little more than its values: $item",
    async ({ item, space, last }) => {
      const child = Bun.spawn(["node", `--max-old-space-size=${space}`, "--input-type=module", "-", item], {
        stdin: bundle,
        stdout: "pipe",
        stderr: "ignore",
        timeout: 20_000,
      });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

      expect({ code, text }).toEqual({ code: 0, text: `${last}\n` });
    },
    30_000,
  );
});
