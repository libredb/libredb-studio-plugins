/**
 * The cells of arrays, maps and rows, read from the text a server sends them as. The answers of `tests/fixtures/presto`
 * are held to what Trino 476 answered to the same statements, which sends the same values as JSON.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BATCH_MAX_BYTES, ROW_MAX_PARTS } from "@libredb/provider-sdk/calls";
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { rowReader } from "../../src/containers";
import { type Signature, type } from "../helpers/presto-coordinator";

/** What each statement of `containers.json` answers, by its name. */
const EXPECTED: Readonly<Record<string, unknown[]>> = {
  array: [[1, null], ["NaN", 1], ['a"b', "[1]", ""], [[1, 2], null], []],
  "scalar-elements": [['{"a":1}', '"x"'], ["AP8="], ["2026-12-28 01:02:03.000"], ["1.10"]],
  "row-in-map-in-row": [[1, ["x", "[1, 2]"], { k: [true, "v"] }]],
  maps: [[1, "x"], { a: null, b: "c" }, { "1": [1] }, {}, null],
  "four-deep": [[[[['deep "q"']]]]],
  "wide-numbers": [
    ["9223372036854775807", "-9223372036854775807"],
    [["9007199254740993"]],
    { "9007199254740993": ["9007199254740993"] },
  ],
  "other-elements": [["10.0.0.1"], ["AgwBAIADRAA="], ["3 00:00:00.000"], ["2026-12-28", null]],
};

interface Captured {
  readonly name: string;
  readonly columns: readonly { readonly typeSignature: unknown }[];
  readonly rows: string;
}

function captured(release: string): Captured[] {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/presto/${release}/containers.json`, import.meta.url), "utf8"),
  ) as Captured[];
}

/** `cell` as a column of `signature` answers it. */
function read(signature: unknown, cell: unknown): unknown {
  return rowReader([signature])?.([cell], new Set())[0] ?? cell;
}

describe.each(["0.300", "0.287"])("an answer of %s", (release) => {
  const answers = captured(release);

  test("has every statement", () => {
    expect(answers.map(({ name }) => name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  test.each(answers.map((answer) => [answer.name, answer] as const))("reads %s", (name, { columns, rows }) => {
    const [row] = JSON.parse(quoteUnsafeIntegers(rows)) as unknown[][];
    expect(row?.map((cell, at) => read(columns[at]?.typeSignature, cell))).toEqual(EXPECTED[name]!);
  });
});

const varchar = type("varchar");
const bigint = type("bigint");

describe("a cell", () => {
  test("of a type that holds no container has no reader", () => {
    for (const rawType of ["varchar", "json", "varbinary", "BingTile", "map_like"]) {
      expect(rowReader([type(rawType)])).toBeNull();
    }
    for (const signature of [undefined, null, "array(varchar)", [], {}, { rawType: 1 }]) {
      expect(rowReader([signature, signature])).toBeNull();
    }
  });

  test("keeps the text of an element that is no container, whatever it looks like", () => {
    expect(read(type("array", varchar), '["[1, 2]","{}"]')).toEqual(["[1, 2]", "{}"]);
    expect(read(type("array", type("json")), '["[1, 2]"]')).toEqual(["[1, 2]"]);
  });

  test.each([
    ["no JSON", type("array", bigint), "[1, 2"],
    ["an empty text", type("array", bigint), ""],
    ["an object for a list", type("array", bigint), '{"a":1}'],
    ["a list for a map", type("map", varchar, bigint), "[1]"],
    ["a number for a row", type("row", bigint), "1"],
    ["null written as text", type("map", varchar, bigint), "null"],
    ["null", type("array", bigint), null],
    ["a truth value", type("array", bigint), true],
  ])("that holds %s stays as it came", (_, signature, cell) => {
    expect(read(signature, cell)).toBe(cell);
  });

  test("with one odd element keeps that one as it came and reads the others", () => {
    expect(read(type("array", type("array", bigint)), '["[1]","[2","[3]"]')).toEqual([[1], "[2", [3]]);
  });

  test("is taken where it came as a list or an object already", () => {
    expect(read(type("array", type("array", bigint)), [[1], "[2]"])).toEqual([[1], [2]]);
    expect(read(type("map", varchar, type("array", bigint)), { a: "[1]" })).toEqual({ a: [1] });
  });

  test("keeps the values past a row's declared fields, and every key of a map", () => {
    expect(read(type("row", type("array", bigint)), '["[1]","[2]"]')).toEqual([[1], "[2]"]);
    const read1 = read(type("map", varchar, type("array", bigint)), '{"__proto__":"[1]","constructor":"[2]"}');
    expect(Object.entries(read1 as object)).toEqual([
      ["__proto__", [1]],
      ["constructor", [2]],
    ]);
  });

  test("of very many maps whose keys are numbers takes little more memory than its text", async () => {
    // Made key by key, they do not fit the child, and would take their memory from this process.
    const { outputs } = await Bun.build({
      entrypoints: [`${import.meta.dir}/../helpers/number-key-maps.ts`],
      target: "node",
    });
    const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-"], {
      stdin: outputs[0]!,
      stderr: "ignore",
      timeout: 20_000,
    });
    expect(await new Response(child.stdout).text()).toBe('{"maps":65000,"last":{"1000":1}}');
  });

  test("is read 32 levels deep, and stays text below them", () => {
    let signature: Signature = varchar;
    let cell: unknown = "x";
    for (let level = 0; level < 40; level += 1) {
      signature = type("array", signature);
      // Lists from the ninth level up, since each level of text doubles its escapes.
      cell = level < 8 ? JSON.stringify([cell]) : [cell];
    }
    let held = read(signature, cell);
    for (let level = 0; level < 32; level += 1) held = (held as unknown[])[0];
    expect(typeof held).toBe("string");
  });
});

describe("a row whose containers have very many items", () => {
  const texts = type("array", varchar);
  const lists = type("array", type("array", bigint));
  const maps = type("map", varchar, type("map", varchar, bigint));

  /** A list of `items` items as the server writes it, of `bytes` bytes with the spaces before its end. */
  const listOf = (items: number, item: string, bytes = 0): string =>
    `${`[${Array.from({ length: items }, () => item).join(",")}`.padEnd(bytes - 1)}]`;

  /** Which of the cells of a row are read as values, and which places are named as text. */
  function readRow(signatures: readonly Signature[], row: readonly unknown[]) {
    const places = new Set<number>();
    const cells = rowReader(signatures)!(row, places);
    return { isRead: cells.map((cell, at) => cell !== row[at]), places: [...places] };
  }

  test("shows them as the texts they came as, and one item less as values", () => {
    const most = listOf(ROW_MAX_PARTS, '"a"', BATCH_MAX_BYTES);
    const more = listOf(ROW_MAX_PARTS + 1, '"a"', BATCH_MAX_BYTES + 4);
    expect(readRow([texts], [most])).toEqual({ isRead: [true], places: [] });
    expect(readRow([texts], [more])).toEqual({ isRead: [false], places: [0] });
  });

  test("counts them all together, and nothing of its other cells", () => {
    const half = listOf(ROW_MAX_PARTS / 2, '"a"', BATCH_MAX_BYTES / 2);
    const signatures = [bigint, texts, varchar, texts, texts, texts];
    expect(readRow(signatures, [1, half, half, half, null, null])).toEqual({
      isRead: [false, true, false, true, false, false],
      places: [],
    });
    expect(readRow(signatures, [1, half, half, half, null, "[]"])).toEqual({
      isRead: [false, false, false, false, false, false],
      places: [1, 3, 5],
    });
  });

  test("counts the items of a text in a text, an empty one as one", () => {
    for (const [signature, item] of [
      [lists, '"[1]"'],
      [lists, '"[]"'],
      [type("array", type("map", varchar, bigint)), '"{}"'],
      [type("array", type("row", bigint)), '"[1]"'],
    ] as const) {
      const [most, more] = [ROW_MAX_PARTS / 2, ROW_MAX_PARTS / 2 + 1].map((items) =>
        listOf(items, item, BATCH_MAX_BYTES),
      );
      expect({ item, ...readRow([signature], [most]) }).toEqual({ item, isRead: [true], places: [] });
      expect({ item, ...readRow([signature], [more]) }).toEqual({ item, isRead: [false], places: [0] });
    }
    const two = '"{\\"a\\":1,\\"b\\":2}"';
    const map = (keys: number): string =>
      `${`{${Array.from({ length: keys }, (_, key) => `"${key}k":${two}`).join(",")}`.padEnd(BATCH_MAX_BYTES)}}`;
    // Each key of the one around is an item, and so are the two of the one it holds.
    expect(readRow([maps], [map(Math.floor(ROW_MAX_PARTS / 3))])).toEqual({ isRead: [true], places: [] });
    expect(readRow([maps], [map(Math.floor(ROW_MAX_PARTS / 3) + 1)])).toEqual({ isRead: [false], places: [0] });
  });

  test("is one whose containers take 1 MiB or more together, whatever the row takes beside them", () => {
    const many = (bytes: number): string => listOf(ROW_MAX_PARTS + 1, "1", bytes);
    expect(readRow([texts], [many(BATCH_MAX_BYTES)]).places).toEqual([0]);
    expect(readRow([texts, varchar], [many(BATCH_MAX_BYTES - 1), "x".repeat(BATCH_MAX_BYTES)]).places).toEqual([]);
    expect(readRow([texts, texts], [many(BATCH_MAX_BYTES - 2), "[]"]).places).toEqual([0, 1]);
    // As UTF-8, which the server sends.
    const letters = Math.ceil(BATCH_MAX_BYTES / 2);
    expect(readRow([texts, texts], [many(0), `["${"ж".repeat(letters)}"]`]).places).toEqual([0, 1]);
  });

  test("hands the parser no text that has too many of them, and none after it", () => {
    const reader = rowReader([texts, texts, lists])!;
    const parse = spyOn(JSON, "parse");
    try {
      reader([listOf(ROW_MAX_PARTS + 1, "1", BATCH_MAX_BYTES), "[]", "[]"], new Set());
      expect(parse).toHaveBeenCalledTimes(0);
      // The second cell, and the list whose last item is one too many.
      reader([null, "[]", listOf(ROW_MAX_PARTS, '"[]"', BATCH_MAX_BYTES)], new Set());
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  test("leaves the rows after it to be read", () => {
    const reader = rowReader([texts])!;
    const more = listOf(ROW_MAX_PARTS + 1, "1", BATCH_MAX_BYTES);
    const places = new Set<number>();
    expect([more, "[1]"].map((cell) => typeof reader([cell], places)[0])).toEqual(["string", "object"]);
  });
});
