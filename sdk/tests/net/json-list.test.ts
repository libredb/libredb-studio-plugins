/**
 * `jsonListReader`: a JSON object's text read in parts, the elements of its one large list apart from the rest.
 *
 * What it answers is held to `JSON.parse` of the whole text: the elements in their order, the object before its list and
 * the object with that list empty, wherever the text is cut, inside a character, an escape or a key alike. A text that
 * is no whole object has no end, so an answer cut short is never read as a complete one. A text that is the list itself
 * is held to the same, with nothing beside its elements.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { ROW_MAX_PARTS } from "@libredb/provider-sdk/calls";
import { type JsonListReader, jsonListReader } from "@libredb/provider-sdk/net";

interface Read {
  readonly elements: unknown[];
  readonly head: unknown;
  readonly end: unknown;
  /** The most bytes the reader held after a part, of the element that had not ended and of the rest. */
  readonly held: number;
}

const parsed = (text: string | null): unknown => (text === null ? null : (JSON.parse(text) as unknown));

/** What a reader of the list `data` answers of `parts`, one after the other. */
function readAll(parts: readonly Uint8Array[], reader: JsonListReader = jsonListReader("data")): Read {
  const elements: unknown[] = [];
  let held = 0;
  let head: unknown = null;
  for (const part of parts) {
    for (const element of reader.take(Buffer.from(part))) elements.push(element);
    head ??= parsed(reader.head());
    held = Math.max(held, reader.unfinished + reader.rest);
  }
  return { elements, head, end: parsed(reader.end()), held };
}

/** `text` cut into parts of `size` bytes, the first of `first`. */
function cut(text: string, size: number, first = size): Uint8Array[] {
  const bytes = Buffer.from(text, "utf8");
  const parts: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += parts.length === 1 ? first : size) {
    parts.push(bytes.subarray(at, at + (parts.length === 0 ? first : size)));
  }
  return parts;
}

/** What `JSON.parse` says a reader has to answer of `text`, an object whose list is `data`. */
function expected(text: string): Omit<Read, "held"> {
  const whole = JSON.parse(text) as Record<string, unknown>;
  const names = Object.keys(whole);
  const before = names.slice(0, names.indexOf("data") + 1);
  return {
    elements: whole.data as unknown[],
    head: Object.fromEntries(before.map((name) => [name, name === "data" ? [] : whole[name]])),
    end: { ...whole, data: [] },
  };
}

/** What `JSON.parse` says a reader has to answer of `text`, which is the list itself. */
function expectedOfList(text: string): Omit<Read, "held"> {
  return { elements: JSON.parse(text) as unknown[], head: [], end: [] };
}

const TEXTS: readonly (readonly [string, string])[] = [
  [
    "rows on their own lines, as a server writes them",
    '{\n\t"meta":\n\t[\n\t\t{"name": "a", "type": "Int8"}\n\t],\n\n\t"data":\n\t[\n\t\t[1, "x"],\n\t\t[2, "y"]\n\t],\n\n\t"rows": 2,\n\t"statistics": {"elapsed": 0.1}\n}\n',
  ],
  [
    "no space at all",
    '{"id":"q","columns":[{"name":"data"}],"data":[["1",null,true],["2",-1.5e3,false]],"stats":{"data":[1]}}',
  ],
  [
    "brackets, braces, commas, quotes and backslashes inside strings",
    '{"a":"]}","data":[["],[","\\"],[\\\\"],{"k]":"}"},"\\\\",",",[]],"b":"\\\\\\"data\\":["}',
  ],
  ["characters of two, three and four bytes", '{"ü":"é","data":["ş","漢字","🧭",{"ğ":"\\u0131"}],"z":"ß"}'],
  ["elements that are no lists", '{"data":[1,-2.5e+10,"three",null,true,{"four":[4]},[5,[6]]]}'],
  ["an empty list", '{"data":[],"rows":0}'],
  ["an empty list with space in it", '{"data" : [ \n ] , "rows" : 0}'],
  ["a string of the list's name before it", '{"name":"data","nested":{"data":[1,2]},"data":[3]}'],
  [
    "lists of names that are nearly its own",
    '{"datax":[1],"dat":[2],"xdata":[3],"da\\nta":[4],"\\ndataa":[9],"data\\u0000":[5],"":[6],"data":[7],"data ":[8]}',
  ],
];

/** What `JSON.parse` says a reader has to answer of `text`, an object whose list stands at `path`. */
function expectedAt(text: string, path: readonly string[]): Omit<Read, "held"> {
  const emptied = (value: unknown, depth: number, isCut: boolean): unknown => {
    if (depth === path.length) return [];
    const entries = Object.entries(value as Record<string, unknown>);
    const last = entries.findIndex(([name]) => name === path[depth]);
    return Object.fromEntries(
      (isCut ? entries.slice(0, last + 1) : entries).map(([name, held], at) => [
        name,
        at === last ? emptied(held, depth + 1, isCut) : held,
      ]),
    );
  };
  const whole = JSON.parse(text) as unknown;
  return {
    elements: path.reduce((value, name) => (value as Record<string, unknown>)[name], whole) as unknown[],
    head: emptied(whole, 0, true),
    end: emptied(whole, 0, false),
  };
}

const NESTED: readonly (readonly [string, readonly string[], string])[] = [
  [
    "a list in one object",
    ["data", "result"],
    '{"status":"ok","data":{"type":"m","result":[[1],{"a":2}],"n":{}},"w":[]}',
  ],
  [
    "a list in three objects",
    ["a", "b", "c"],
    '{"x":{"b":{"c":[1]}},"a":{"c":[2],"b":{"a":[3],"c":[4,5]},"z":1},"c":[6]}',
  ],
  [
    "objects with one name inside each other",
    ["a", "a"],
    '{"b":{"a":[1]},"a":{"b":{"a":[2]},"a":[3]},"c":{"a":{"a":[4]}}}',
  ],
  [
    "the name in a list and in strings before it",
    ["data", "result"],
    '{"l":[{"data":{"result":[1]}}],"s":"data","result":[2],"data":{"s":"result","data":{"result":[3]},"result":[4]}}',
  ],
  ["an empty list with space around all of it", ["data", "result"], ' { "data" : { "result" : [ ] } , "n" : 0 } '],
];

/** Texts whose list is no JSON, though each piece of some of them is. */
const NO_LISTS: readonly string[] = [
  '{"data":[1,,2]}',
  '{"data":[,1]}',
  '{"data":[1,]}',
  '{"data":[1, ]}',
  '{"data":[,]}',
  '{"data":[:]}',
  '{"data":[1 2]}',
  '{"data":[1}}',
  '{"data":[\u00a0]}',
  '{"data":[1,\v]}',
];

describe("jsonListReader", () => {
  test.each(TEXTS)("%s: the same wherever the text is cut", (_what, text) => {
    const wanted = expected(text);
    const length = Buffer.byteLength(text);
    for (let first = 1; first <= length; first++) {
      const { elements, head, end } = readAll(cut(text, length, first));
      expect({ first, elements, head, end }).toEqual({ first, ...wanted });
    }
    for (const size of [1, 2, 3, 5, 7]) {
      const { elements, head, end } = readAll(cut(text, size));
      expect({ size, elements, head, end }).toEqual({ size, ...wanted });
    }
  });

  test("generated objects read in parts of every size are what JSON.parse reads of them", () => {
    let seed = 20_261_228;
    const random = (below: number): number => {
      // mulberry32: every bit of it varies, as the low bits of a plain congruential generator do not.
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
    const strings = [
      "",
      "a",
      'q"uote',
      "back\\slash",
      "]",
      "[",
      "{",
      "}",
      ",",
      ":",
      "é漢🧭",
      "\n\t",
      "data",
      '"data":[',
    ];
    const value = (depth: number): unknown => {
      switch (random(depth > 3 ? 5 : 8)) {
        case 0:
          return random(1_000_000) - 500_000;
        case 1:
          return random(1000) / 7;
        case 2:
          return null;
        case 3:
          return random(2) === 0;
        case 4:
          return strings[random(strings.length)]!.repeat(random(3));
        case 5:
          return Object.fromEntries(
            Array.from({ length: random(4) }, (_, at) => [`${strings[random(strings.length)]}${at}`, value(depth + 1)]),
          );
        default:
          return Array.from({ length: random(5) }, () => value(depth + 1));
      }
    };
    for (let round = 0; round < 2000; round++) {
      const members: [string, unknown][] = Array.from({ length: random(4) }, (_, at) => [`m${at}`, value(0)]);
      members.splice(random(members.length + 1), 0, ["data", Array.from({ length: random(12) }, () => value(0))]);
      const text = JSON.stringify(Object.fromEntries(members), null, random(3) === 0 ? 2 : 0);
      const { elements, head, end } = readAll(cut(text, 1 + random(40)));
      expect({ round, elements, head, end }).toEqual({ round, ...expected(text) });

      const path = ["data", "in", "data"].slice(0, 1 + random(3));
      const inside = path.slice(0, -1).reduceRight<unknown>(
        (held, name) =>
          Object.fromEntries([
            ["a", value(1)],
            [name, held],
            ["z", value(1)],
          ]),
        JSON.parse(text.replaceAll('"data"', JSON.stringify(path.at(-1)))) as unknown,
      );
      const nested = JSON.stringify(inside, null, random(3) === 0 ? 2 : 0);
      const deep = readAll(cut(nested, 1 + random(40)), jsonListReader(path));
      expect({ round, path, elements: deep.elements, head: deep.head, end: deep.end }).toEqual({
        round,
        path,
        ...expectedAt(nested, path),
      });

      const list = JSON.stringify(expected(text).elements, null, random(3) === 0 ? 2 : 0);
      const alone = readAll(cut(list, 1 + random(40)), jsonListReader(null));
      expect({ round, elements: alone.elements, head: alone.head, end: alone.end }).toEqual({
        round,
        ...expectedOfList(list),
      });
    }
  });

  test.each(NO_LISTS)("%j fails as the parser does wherever the text is cut", (text) => {
    expect(() => JSON.parse(text)).toThrow();
    for (let size = 1; size <= Buffer.byteLength(text); size++) {
      expect(() => readAll(cut(text, size))).toThrow(SyntaxError);
    }
  });

  test.each(NESTED)("%s: the same wherever the text is cut", (_what, path, text) => {
    const wanted = expectedAt(text, path);
    for (let size = 1; size <= Buffer.byteLength(text); size++) {
      const { elements, head, end } = readAll(cut(text, size), jsonListReader(path));
      expect({ size, elements, head, end }).toEqual({ size, ...wanted });
    }
  });

  test("a path of one name and of none read what the name and null read", () => {
    const text = '{"a":1,"data":[1,[2]],"b":{"data":[3]}}';
    expect(readAll(cut(text, 5), jsonListReader(["data"]))).toEqual(readAll(cut(text, 5)));
    expect(readAll(cut("[1,[2]]", 3), jsonListReader([]))).toEqual(readAll(cut("[1,[2]]", 3), jsonListReader(null)));
  });

  test("a member on the path that is no object, and an object without the list, are passed over", () => {
    for (const text of [
      '{"data":null,"result":[1]}',
      '{"data":[{"result":[1]}]}',
      '{"data":[[1]],"result":[1]}',
      '{"data":{"result":{"result":[1]}}}',
      '{"data":{"other":[1]},"result":[2]}',
      '{"data":{"other":1},"later":{"result":[2]}}',
    ]) {
      const { elements, head, end } = readAll(cut(text, 4), jsonListReader(["data", "result"]));
      expect({ text, elements, head, end }).toEqual({ text, elements: [], head: null, end: JSON.parse(text) });
    }
    const later = readAll(cut('{"data":{"other":[1]},"data":{"result":[2]}}', 4), jsonListReader(["data", "result"]));
    expect(later.elements).toEqual([2]);
  });

  test("the list is the first one of its name, and another member of that name belongs to the rest", () => {
    const { elements, end } = readAll(cut('{"data":[1],"data":[2]}', 3));
    expect({ elements, end }).toEqual({ elements: [1], end: { data: [2] } });
  });

  test("it holds no more than the rest and the element that has not ended", () => {
    const row = JSON.stringify(["x".repeat(1000)]);
    const text = `{"meta":[1],"data":[${Array.from({ length: 5000 }, () => row).join(",")}],"rows":5000}`;
    const { elements, held } = readAll(cut(text, 64 * 1024));
    expect(elements.length).toBe(5000);
    expect(held).toBeLessThanOrEqual('{"meta":[1],"data":['.length + row.length);
  });

  test("an element is counted while it comes, apart from the rest", () => {
    const reader = jsonListReader("data");
    expect(reader.take(Buffer.from('{"data":["'))).toEqual([]);
    expect([reader.unfinished, reader.rest]).toEqual([1, '{"data":['.length]);
    for (let part = 0; part < 10; part++) expect(reader.take(Buffer.alloc(1000, "x"))).toEqual([]);
    expect([reader.unfinished, reader.rest]).toEqual([10_001, '{"data":['.length]);
    expect(reader.take(Buffer.from('","y"'))).toEqual(["x".repeat(10_000)]);
    expect(reader.unfinished).toBe(3);
    expect(reader.take(Buffer.from("]}"))).toEqual(["y"]);
    expect([reader.unfinished, reader.rest]).toEqual([0, '{"data":[]}'.length]);
  });

  test("elements of many megabytes are read among small ones, in parts and all at once", () => {
    const text = 'ж漢🧭\n"x\\/'.repeat(150_000);
    const numbers = Array.from({ length: 400_000 }, (_, at) => at);
    const row = [1, text, ["a", [text, null], { note: text }], "z".repeat(5000)];
    const whole = JSON.stringify({ meta: [1], data: ["first", row, 2, numbers, row, [], text], rows: 7 });
    const wanted = expected(whole);
    for (const size of [64 * 1024, 64 * 1024 + 7, 1_500_000, Buffer.byteLength(whole)]) {
      const { elements, head, end, held } = readAll(cut(whole, size));
      // Compared by hand: a failed comparison of the runner would print all of it.
      expect({ size, elements: Bun.deepEquals(elements, wanted.elements), head, end }).toEqual({
        size,
        elements: true,
        head: wanted.head,
        end: wanted.end,
      });
      expect(held).toBeLessThan(Buffer.byteLength(JSON.stringify(row)) + size);
    }
  });

  test("a parser of the caller's reads every element, a large one without its long strings", () => {
    const texts: string[] = [];
    const reader = jsonListReader("data", (text) => {
      texts.push(text);
      return JSON.parse(text.replace(/\b9007199254740993\b/g, '"$&"'));
    });
    const long = "x".repeat(2_000_000);
    const elements: unknown[] = [];
    for (const part of cut(`{"data":[9007199254740993,["${long}",9007199254740993]]}`, 64 * 1024)) {
      elements.push(...reader.take(Buffer.from(part)));
    }
    expect(elements).toEqual(["9007199254740993", [long, "9007199254740993"]]);
    expect(texts).toEqual(["[9007199254740993]", '[["",9007199254740993]]']);
  });

  test("a parser finds the short strings of a large element, and none of its long ones", () => {
    const texts: string[] = [];
    const reader = jsonListReader("data", (text) => {
      texts.push(text);
      return JSON.parse(text);
    });
    const cells = [4095, 4096, 300_000, 300_000, 300_000, 300_000].map((length) => "x".repeat(length));
    expect(reader.take(Buffer.from(`{"data":[${JSON.stringify(cells)}]}`))).toEqual([cells]);
    expect(texts).toEqual([JSON.stringify([[cells[0], "", "", "", "", ""]])]);
  });

  test("the lists and objects of a row with very many items stay text, and their places are told", () => {
    const many = `[${Array.from({ length: ROW_MAX_PARTS + 1 }, (_, at) => `{ "k":${at} }`).join(",")}]`;
    const rows = ["[1,[2],{}]", `["a",{"b":[3]},${many}]`, '["c",[4],[5]]'];
    for (const size of [64 * 1024, 1_500_000, many.length * 2]) {
      const reader = jsonListReader("data");
      expect([...reader.textPlaces]).toEqual([]);
      const elements = cut(`{"data":[${rows.join(",")}]}`, size).flatMap((part) => reader.take(Buffer.from(part)));
      expect([elements[0], elements[2]]).toEqual([
        [1, [2], {}],
        ["c", [4], [5]],
      ]);
      const [a, object, list] = elements[1] as unknown[];
      expect({ size, a, object, isText: list === many }).toEqual({ size, a: "a", object: '{"b":[3]}', isText: true });
      expect([...reader.textPlaces]).toEqual([1, 2]);
    }
  });

  test("a large element is read whatever room its memory has left for its last bytes", () => {
    const first = 1_500_000;
    for (const length of [2 * first - 1, 2 * first, 2 * first + 1, 2 * first + 2]) {
      const element = "x".repeat(length - 2);
      const text = Buffer.from(`{"data":["${element}"]}`);
      const at = '{"data":['.length + first;
      const reader = jsonListReader("data");
      expect(reader.take(text.subarray(0, at))).toEqual([]);
      expect(reader.unfinished).toBe(first);
      const [read] = reader.take(text.subarray(at));
      expect({ length, isWhole: read === element }).toEqual({ length, isWhole: true });
    }
  });

  test("the memory of a large element doubles as it grows, and what it had is given back", () => {
    const allocate = spyOn(Buffer, "allocUnsafeSlow");
    try {
      const element = "x".repeat(16 * 1_048_576);
      const reader = jsonListReader("data");
      const elements = cut(`{"data":["${element}"]}`, 64 * 1024).flatMap((part) => reader.take(Buffer.from(part)));
      expect(elements.length === 1 && elements[0] === element).toBe(true);
      expect(allocate.mock.calls.map(([size]) => Math.round(size / 1_048_576))).toEqual([2, 4, 8, 17]);
      expect(allocate.mock.results.map(({ value }) => (value as Buffer).length)).toEqual([0, 0, 0, 0]);
    } finally {
      allocate.mockRestore();
    }
  });

  test("a large element that is no JSON fails as the parser does", () => {
    const long = "x".repeat(2_000_000);
    for (const text of [`["${long}" 1]`, `["${long}\\x"]`, `["${long}\n"]`, `[,"${long}"]`, `["${long}"}`]) {
      const parts = cut(`{"data":[1,${text},2]}`, 64 * 1024);
      const reader = jsonListReader("data");
      let failed: unknown;
      try {
        for (const part of parts) reader.take(Buffer.from(part));
      } catch (error) {
        failed = error;
      }
      expect({ text: `${text.slice(0, 5)} ${text.slice(-5)}`, isSyntax: failed instanceof SyntaxError }).toEqual({
        text: `${text.slice(0, 5)} ${text.slice(-5)}`,
        isSyntax: true,
      });
      expect(reader.unfinished).toBe(0);
    }
  });

  test("a text that is no whole object has no end, whatever its elements were", () => {
    for (const text of [
      "",
      '{"data":[1,2',
      '{"data":[1,2]',
      '{"a":1',
      "[1,2]",
      "Code: 62. {}",
      "<html>",
      '{"a":1} x',
      "null",
    ]) {
      const reader = jsonListReader("data");
      reader.take(Buffer.from(text));
      expect({ text, end: reader.end() }).toEqual({ text, end: null });
      expect(reader.unfinished + reader.rest).toBeLessThanOrEqual(text.length);
    }
  });

  test("an object without the list, or with another value under its name, is its own rest", () => {
    for (const text of [
      '{"error":{"message":"no"}}',
      '{"data":null,"a":[1]}',
      '{"data":{"segments":[1]}}',
      '{"d\\u0061ta":[1]}',
    ]) {
      const { elements, head, end } = readAll(cut(text, 3));
      expect({ elements, head, end }).toEqual({ elements: [], head: null, end: JSON.parse(text) });
    }
  });
});

describe("jsonListReader of a text that is the list itself", () => {
  test.each(TEXTS)("%s: the same wherever the text is cut", (_what, text) => {
    const { elements: wanted } = expected(text);
    for (const list of [JSON.stringify(wanted), `\n ${JSON.stringify(wanted, null, "\t")} \r\n`]) {
      const length = Buffer.byteLength(list);
      for (let first = 1; first <= length; first++) {
        const { elements, head, end } = readAll(cut(list, length, first), jsonListReader(null));
        expect({ first, elements, head, end }).toEqual({ first, elements: wanted, head: [], end: [] });
      }
      for (const size of [1, 2, 3, 5, 7]) {
        const { elements, head, end } = readAll(cut(list, size), jsonListReader(null));
        expect({ size, elements, head, end }).toEqual({ size, elements: wanted, head: [], end: [] });
      }
    }
  });

  test.each(NO_LISTS)("the list of %j fails as the parser does wherever it is cut", (text) => {
    const list = text.slice('{"data":'.length, -1);
    expect(() => JSON.parse(list)).toThrow();
    for (let size = 1; size <= Buffer.byteLength(list); size++) {
      expect(() => readAll(cut(list, size), jsonListReader(null))).toThrow(SyntaxError);
    }
  });

  test("an element is counted while it comes, and one of many megabytes is read among small ones", () => {
    const large = ["ж".repeat(1_000_000), 7];
    const reader = jsonListReader(null);
    const elements: unknown[] = [];
    let most = 0;
    for (const part of cut(JSON.stringify([["a"], large, ["b"]]), 64 * 1024)) {
      elements.push(...reader.take(Buffer.from(part)));
      most = Math.max(most, reader.unfinished);
      expect(reader.rest).toBeLessThanOrEqual("[]".length);
    }
    expect(Bun.deepEquals(elements, [["a"], large, ["b"]])).toBe(true);
    expect(most).toBeGreaterThan(1_900_000);
    expect([reader.unfinished, reader.head(), reader.end()]).toEqual([0, "[]", "[]"]);
  });

  test("a text that is no whole list has no end, and one that is no list at all is its own rest", () => {
    for (const text of ["", " ", "[1,2", "[1,[2]", "[1] x", "[1],", "[1][2]"]) {
      const reader = jsonListReader(null);
      reader.take(Buffer.from(text));
      expect({ text, end: reader.end() }).toEqual({ text, end: null });
      expect(reader.unfinished + reader.rest).toBeLessThanOrEqual(text.length);
    }
    for (const text of ['{"error":"no","data":[1]}', "null", "7", '"[1]"', "Code: 62. [1]", "<html>"]) {
      const reader = jsonListReader(null);
      expect(reader.take(Buffer.from(text))).toEqual([]);
      expect({ text, head: reader.head(), end: reader.end(), rest: reader.rest }).toEqual({
        text,
        head: null,
        end: null,
        rest: text.length,
      });
    }
  });
});
