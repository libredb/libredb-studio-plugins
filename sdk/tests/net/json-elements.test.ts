/**
 * The text of a JSON list read from its bytes (src/net/json-elements.ts), its long strings decoded from the bytes they
 * stand in and set into what the parser reads of the rest.
 *
 * It answers what `JSON.parse` answers of the same text and fails where that fails. So every text here is read with
 * each of its strings counted as a long one and with none, and the memory it takes is held in a Node child.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { BATCH_MAX_BYTES, ROW_MAX_PARTS } from "@libredb/provider-sdk/calls";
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

  describe("a row with very many items in its lists and objects", () => {
    /** A list of `parts` parts, itself one of them, that takes about `characters`. */
    const listOf = (parts: number, characters = 0): string => {
      const item = `"${"é".repeat(Math.ceil(characters / parts / 2))}"`;
      return `[${Array.from({ length: parts }, () => item).join(", ")}]`;
    };
    const many = listOf(ROW_MAX_PARTS, BATCH_MAX_BYTES);
    const long = "漢".repeat(5000);

    test("shows them as the text they came as, and the rest of it and the other rows as ever", () => {
      const last = `{"n": 12345678901234567890, "text": "${long}"}`;
      const text = `[[1,["${long}"]],[ "${long}\\n",${many} ,7,${last}, "z"],[{"k":[2]},"${long}"]]`;
      const places = new Set<number>();
      const list = readList(ownBytes(text), LONG_STRING_BYTES, JSON.parse, places) as unknown[][];
      expect([list[0], list[2]]).toEqual([
        [1, [long]],
        [{ k: [2] }, long],
      ]);
      const [first, stayed, number, object, z] = list[1]!;
      expect([first === `${long}\n`, stayed === many, number, object === last, z]).toEqual([true, true, 7, true, "z"]);
      expect([...places]).toEqual([1, 3]);
    });

    test("is one of more parts than the most a row has as values, all its lists and objects together", () => {
      const half = listOf(ROW_MAX_PARTS / 2, BATCH_MAX_BYTES);
      for (const [cells, staysText] of [
        [[many], false],
        [[many, "[]"], true],
        [[many, "{}"], true],
        [[half, half], false],
        [[half, half, "{}"], true],
        [[half, "1", half, '"[,{"', "2"], false],
      ] as const) {
        const places = new Set<number>();
        readList(ownBytes(`[[${cells.join(",")}]]`), LONG_STRING_BYTES, JSON.parse, places);
        expect({ cells: cells.map((cell) => cell.slice(0, 5)), staysText: places.size > 0 }).toEqual({
          cells: cells.map((cell) => cell.slice(0, 5)),
          staysText,
        });
      }
    });

    test("is one whose lists and objects take a batch or more", () => {
      const small = listOf(ROW_MAX_PARTS + 1);
      expect(small.length).toBeLessThan(BATCH_MAX_BYTES);
      const places = new Set<number>();
      const text = `[["${"x".repeat(BATCH_MAX_BYTES)}",${small}]]`;
      expect(Bun.deepEquals(readList(ownBytes(text), LONG_STRING_BYTES, JSON.parse, places), JSON.parse(text))).toBe(
        true,
      );
      expect([...places]).toEqual([]);
    });

    test("is one of exactly a batch of them, brackets and all, and none of a byte less", () => {
      const items = listOf(ROW_MAX_PARTS + 1).slice(0, -1);
      const listOfBytes = (bytes: number): string => `${items.padEnd(bytes - 1)}]`;
      for (const [cells, staysText] of [
        [[listOfBytes(BATCH_MAX_BYTES)], true],
        [[listOfBytes(BATCH_MAX_BYTES - 1)], false],
        [[listOfBytes(BATCH_MAX_BYTES - 2), "{}"], true],
        [[listOfBytes(BATCH_MAX_BYTES - 3), "{}"], false],
      ] as const) {
        const places = new Set<number>();
        readList(ownBytes(`[[${cells.join(",")}]]`), LONG_STRING_BYTES, JSON.parse, places);
        expect({ bytes: cells.join("").length, staysText: places.size > 0 }).toEqual({
          bytes: cells.join("").length,
          staysText,
        });
      }
    });

    test("is counted by itself, whatever the row before it had", () => {
      // The first and the last have too many parts, and the one between them the bytes: none has both.
      const rows = [listOf(ROW_MAX_PARTS + 1), `["${"x".repeat(BATCH_MAX_BYTES)}"]`, listOf(ROW_MAX_PARTS + 1)];
      const text = `[${rows.map((cell) => `[${cell}]`).join(",")}]`;
      const places = new Set<number>();
      expect(Bun.deepEquals(readList(ownBytes(text), LONG_STRING_BYTES, JSON.parse, places), JSON.parse(text))).toBe(
        true,
      );
      expect([...places]).toEqual([]);
    });

    test("keeps its cells in their places, those that hold long strings among them", () => {
      const holding = `["${long}",${many.slice(1)}`;
      const text = `[["${long}1",${holding},"${long}2",{"k":["${long}"]},"${long}3"]]`;
      const places = new Set<number>();
      const [row] = readList(ownBytes(text), LONG_STRING_BYTES, JSON.parse, places) as [unknown[]];
      const wanted = [`${long}1`, holding, `${long}2`, `{"k":["${long}"]}`, `${long}3`];
      expect(row.map((cell, at) => cell === wanted[at])).toEqual([true, true, true, true, true]);
      expect([...places]).toEqual([1, 3]);
    });

    test("may have any number of them", () => {
      const cells = 1_200_000;
      const places = new Set<number>();
      const [row] = readList(ownBytes(`[[${"[],".repeat(cells - 1)}[]]]`), LONG_STRING_BYTES, JSON.parse, places) as [
        unknown[],
      ];
      expect(row.length).toBe(cells);
      expect(row.every((cell) => cell === "[]")).toBe(true);
      expect(places.size).toBe(cells);
    });

    test("is none of an element that is no list, nor one of many cells", () => {
      const cells = listOf(ROW_MAX_PARTS + 1, BATCH_MAX_BYTES);
      for (const text of [`[{"k":${cells}}]`, `[${cells}]`]) {
        const places = new Set<number>();
        expect(Bun.deepEquals(readList(ownBytes(text), LONG_STRING_BYTES, JSON.parse, places), JSON.parse(text))).toBe(
          true,
        );
        expect([...places]).toEqual([]);
      }
    });

    test("fails as the parser does where the text around them is no JSON", () => {
      const more = listOf(ROW_MAX_PARTS + 1, BATCH_MAX_BYTES);
      for (const text of [
        `[[${more} 1]]`,
        `[[1 ${more}]]`,
        `[[${more},]]`,
        `[[${more}}]`,
        `[[${more}]`,
        `[[${more}]}]`,
      ]) {
        expect({ end: text.slice(-4), isSyntax: outcome(() => readList(ownBytes(text), LONG_STRING_BYTES)) }).toEqual({
          end: text.slice(-4),
          isSyntax: { failed: true },
        });
      }
    });
  });

  test("a text whose brackets close crosswise is refused before the parser reads it, also in what would stay text", () => {
    const items = `[${"1,".repeat(ROW_MAX_PARTS)}"${"x".repeat(BATCH_MAX_BYTES)}"]`;
    let reads = 0;
    const parse = (): unknown => (reads += 1);
    for (const text of [`[[{"a":${items},"b":1],[2}]]`, `[[1,{"a":${items},"b":1],[2}]]`, "[[1}]", '[{"a":1]]']) {
      expect(outcome(() => readList(ownBytes(text), LONG_STRING_BYTES, parse))).toEqual({ failed: true });
    }
    expect(reads).toBe(0);
  });

  test("it gives back the memory it was handed, whether it answers or fails", () => {
    for (const text of ['["abc",1]', "[1]", '["abc"', '["abc"}']) {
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
