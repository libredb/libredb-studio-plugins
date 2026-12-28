/**
 * The text of a JSON list read from its bytes (src/net/json-elements.ts), its long strings decoded from the bytes they
 * stand in and set into what the parser reads of the rest.
 *
 * It answers what `JSON.parse` answers of the same text and fails where that fails. So every text here is read with
 * each of its strings counted as a long one and with none, and the memory it takes is held in a Node child.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { LONG_STRING_BYTES, readList } from "../../src/net/json-elements";
import { boundedChild } from "../helpers/node-child";

/** `text` in memory of its own, as `readList` takes it. */
function ownBytes(text: string | Uint8Array): Buffer {
  const bytes = Buffer.from(text as string);
  const own = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(own);
  return own;
}

/** What `read` answers, or that it failed as the parser does. */
function outcome(read: () => unknown): unknown {
  try {
    return { value: read() };
  } catch (error) {
    return { failed: error instanceof SyntaxError };
  }
}

/** Holds `readList` of `text` to `JSON.parse` of it, from strings of one byte on, of three and with none. */
function same(text: string | Uint8Array): void {
  const wanted = outcome(() => JSON.parse(Buffer.from(text as string).toString("utf8")));
  for (const longBytes of [1, 3, LONG_STRING_BYTES]) {
    expect({ text, longBytes, ...(outcome(() => readList(ownBytes(text), longBytes)) as object) }).toEqual({
      text,
      longBytes,
      ...(wanted as object),
    });
  }
}

describe("readList", () => {
  test.each([
    ["no element", "[]"],
    ["space alone", " [ \n ] "],
    ["strings and what is none", '["a", 1, null, true, -1.5e3, "bc", {"k": "v"}, ["d", ["e", ["f", ["g"]]]], ""]'],
    ["rows of cells", '[["one","two"],["three"],[],["four",null,"five"]]'],
    ["structure inside strings", '["[1,2]","{\\"a\\":1}",",,","]","[",[":","}"]]'],
    [
      "every escape",
      '["\\"\\\\\\/\\b\\f\\n\\r\\t","a\\u0041\\u00e9\\u6f22b","\\u0000\\u001f\\u007f\\u0080\\u07ff\\u0800\\uffff"]',
    ],
    ["an escape as the last of a string", '["ab\\n","\\\\","x\\""]'],
    ["surrogates in pairs", '["\\ud83e\\udded","a\\uD83D\\uDE00b","\\udbff\\udfff","\\ud800\\udc00"]'],
    [
      "half a pair before what is no second half",
      '["\\ud83e\\ue000","\\ud83e\\udbff","\\ud83exudded","\\ud83e\\ndded"]',
    ],
    ["a second half alone", '["\\udc00","\\udfff","\\udc00\\udc00","\\udfff\\udfff"]'],
    [
      "half a pair",
      '["\\ud83e","\\udded","\\ud83e\\ud83e\\udded","\\ud83ex","\\ud83e\\n","\\ud83e\\u0041","a\\udc00b"]',
    ],
    ["characters of two, three and four bytes", '["é","ş漢","🧭🧭",["ğ\\u0131ı"]]'],
    ["a byte order mark", '["\ufeffa","\\ufeffb"]'],
    ["long strings inside an object", '[{"a":"b","c":["d",{"e":"f"}]},"g",{"h":[["i"]]},"j"]'],
    ["a member named __proto__", '[{"__proto__":"a"},"b"]'],
    ["space between everything", ' [ "ab" ,\t[ "cd"\n, "ef" ] , "gh" ]\r\n'],
  ])("%s: what the parser reads", (_what, text) => same(text));

  test.each([
    '["a""b"]',
    '["a" "b"]',
    '["a"1]',
    '[1"a"]',
    '["a".5]',
    '[-"a"]',
    '["a":1]',
    '[,"a"]',
    '["a",]',
    '["a",,"b"]',
    '["a"',
    '["a"]]',
    '["a"}',
    '[["a"}]',
    '{"a":"b"',
    '["a]',
    '["a\\"]',
    '["\\x41"]',
    '["\\u12g4"]',
    '["\\u12"]',
    '["\\u004/"]',
    '["\\u004:"]',
    '["\\u004@"]',
    '["\\u004`"]',
    '["\\ud83e\\u12"]',
    '["a\nb"]',
    '["a\u0000b"]',
    '["a\u001fb"]',
    '["a"]x',
    "[tru]",
    "",
    "]",
    '],"a",["b"',
    '}{["abc"]',
  ])("%j: fails as the parser does", (text) => {
    expect(() => JSON.parse(text)).toThrow(SyntaxError);
    same(text);
  });

  test("bytes that are no UTF-8 are what the parser reads of the decoded text", () => {
    for (const bytes of [[0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0xa7], [0xa9, 0xa9], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
      const [quote, comma] = [0x22, 0x2c];
      const escaped = [...Buffer.from("\\u00e9"), ...bytes, ...Buffer.from("\\n"), ...bytes];
      same(new Uint8Array([0x5b, quote, ...bytes, quote, comma, quote, ...escaped, quote, 0x5d]));
    }
  });

  test("generated lists are what the parser reads of them", () => {
    let seed = 20_261_229;
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
    const pieces = [
      "a",
      '\\"',
      "\\\\",
      "\\/",
      "\\n",
      "\\u0041",
      "\\u00e9",
      "\\ud83e\\udded",
      "\\ud83e",
      "é",
      "漢",
      "🧭",
    ];
    const broken = ["\\x", "\n", '"', "\\u00", "]", ","];
    const string = (): string => {
      const parts = Array.from({ length: random(7) }, () => pieces[random(pieces.length)]!);
      if (random(60) === 0) parts.splice(random(parts.length + 1), 0, broken[random(broken.length)]!);
      return `"${parts.join("")}"`;
    };
    const value = (depth: number): string => {
      switch (random(depth > 4 ? 4 : 7)) {
        case 0:
          return String(random(1000) / 8);
        case 1:
          return ["null", "true", "false"][random(3)]!;
        case 2:
        case 3:
          return string();
        case 4:
          return `{${Array.from({ length: random(3) }, (_, at) => `"k${at}":${value(depth + 1)}`).join(",")}}`;
        default:
          return `[${Array.from({ length: random(5) }, () => value(depth + 1)).join(random(2) === 0 ? "," : " , ")}]`;
      }
    };
    for (let round = 0; round < 3000; round += 1) {
      same(`[${Array.from({ length: random(6) }, () => value(0)).join(",")}]`);
    }
  });

  test("a long string in an object, or more than three lists deep, is the parser's to read", () => {
    const texts: string[] = [];
    const parse = (text: string): unknown => {
      texts.push(text);
      return JSON.parse(text);
    };
    const text = '["aaa",["bbb",["ccc",["ddd"]]],{"k":"eee"}]';
    expect(readList(ownBytes(text), 3, parse)).toEqual(JSON.parse(text) as unknown[]);
    expect(texts).toEqual(['["",["",["",["ddd"]]],{"k":"eee"}]']);
  });

  test("a parser that keeps no list at its place is refused, where it would lose a long string", () => {
    const text = '[["abc",7]]';
    const moved: readonly ((list: [string, number][]) => unknown)[] = [
      (list) => list.map(([a, b]) => ({ a, b })),
      (list) => list.map((row) => row.join()),
      (list) => list.map((row) => row.toReversed()),
      () => ({}),
      () => null,
    ];
    for (const change of moved) {
      expect(() => readList(ownBytes(text), 3, (rest) => change(JSON.parse(rest) as [string, number][]))).toThrow(
        new TypeError("The parser of a JSON answer's rows has to keep every list and the place of each of its items."),
      );
    }
  });

  test("it gives back the memory it was handed, whether it answers or fails", () => {
    for (const text of ['["abc",1]', "[1]", '["abc"']) {
      const bytes = ownBytes(text);
      outcome(() => readList(bytes, 1));
      expect({ text, left: bytes.length }).toEqual({ text, left: 0 });
    }
  });

  describe("the memory a row of many megabytes takes, in a Node child", () => {
    const MIB = 1_048_576;
    interface Deps {
      readonly readList: typeof readList;
      readonly LONG_STRING_BYTES: number;
    }
    interface Peak {
      readonly length: number;
      readonly grownMiB: number;
    }
    /**
     * Runs in the child, from its text. The peak is the process's own (`maxRSS`), from when the row's bytes stood in
     * memory: what is counted is what reading them took on top.
     */
    const runCase = (deps: Deps, name: string): Peak => {
      const [start, end] = [Buffer.from(name === "wide" ? '[["ж' : '[["'), Buffer.from('",1]]')];
      const body = 24 * 1_048_576;
      const bytes = Buffer.allocUnsafeSlow(start.length + body + end.length);
      start.copy(bytes);
      bytes.fill(name === "escaped" ? "\\n" : "x", start.length, start.length + body);
      end.copy(bytes, start.length + body);
      const before = process.resourceUsage().maxRSS;
      const list = deps.readList(bytes, deps.LONG_STRING_BYTES) as [[string, number]];
      return { length: list[0][0].length, grownMiB: (process.resourceUsage().maxRSS - before) / 1024 };
    };
    const child = boundedChild({
      label: "json-elements",
      imports: [
        {
          from: path.join(import.meta.dir, "../../src/net/json-elements.ts"),
          names: ["readList", "LONG_STRING_BYTES"],
        },
      ],
      runCase,
      heapLimitMiB: 64,
      timeoutMs: 20_000,
    });
    beforeAll(() => child.build());
    afterAll(() => child.remove());

    test.each([
      // One copy of it, of one byte a character, or of two.
      ["plain", 24],
      ["wide", 48],
      ["escaped", 12],
    ])("%s: about %d MiB beside its bytes", async (name, copyMiB) => {
      const { length, grownMiB } = await child.run<Peak>(name);
      expect(length).toBeGreaterThan(name === "escaped" ? 11 * MIB : 23 * MIB);
      expect(grownMiB).toBeLessThan(copyMiB + 12);
    });
  });
});
