/** An answer's lists as rows, and the answers that are none of Chroma's. */
import { describe, expect, test } from "bun:test";
import type { JsonCellText } from "@libredb/provider-sdk/calls";
import { parseExact } from "../../src/answer";
import { cellsOf, idsOf, keysLeftOut, recordsOfGet, type Row, rowsOfQuery } from "../../src/rows";

const include = (...names: string[]) => new Set(names);
const plain = (rows: readonly Row[]) => rows.map((row) => [...row]);

describe("the records of a get", () => {
  test("are the entries at one place of each list, a key of the metadata a cell", () => {
    const body = parseExact(
      '{"ids":["a","b"],"documents":["one",null],"metadatas":[{"id":7,"__proto__":1,"constructor":"c"},null],"embeddings":null,"uris":null}',
    );
    const { ids, rows, leftOut } = recordsOfGet(body, include("documents", "metadatas"), 2);
    expect(ids).toEqual(["a", "b"]);
    expect(plain(rows)).toEqual([
      [
        ["id", "a"],
        ["document", "one"],
        ["metadata.id", 7],
        ["__proto__", 1],
        ["constructor", "c"],
      ],
      [
        ["id", "b"],
        ["document", null],
      ],
    ]);
    expect(leftOut).toBe(0);
  });

  test("a part that was not asked for is not read", () => {
    const body = { ids: ["a"], documents: "odd", metadatas: 5 };
    expect(plain(recordsOfGet(body, include(), 1).rows)).toEqual([[["id", "a"]]]);
  });

  test("the most keys too long for a column that one record has are counted", () => {
    const long = "k".repeat(1_001);
    const metadatas = [{ [long]: 1 }, { [long]: 1, [`${long}2`]: 1, a: 1 }];
    const { rows, leftOut } = recordsOfGet({ ids: ["a", "b"], metadatas }, include("metadatas"), 2);
    expect(leftOut).toBe(2);
    expect([...(rows[1] ?? [])]).toEqual([
      ["id", "b"],
      ["a", 1],
    ]);
    expect([0, 1, 2].map(keysLeftOut)).toEqual([
      [],
      ["A record here has 1 metadata key that is longer than 1,000 characters, which is not shown as a column."],
      ["A record here has 2 metadata keys that are longer than 1,000 characters, which are not shown as a column."],
    ]);
  });

  test.each<[string, unknown]>([
    ["no object", []],
    ["no ids", {}],
    ["an id that is no text", { ids: [1], documents: [null] }],
    ["more records than were asked for", { ids: ["a", "b", "c"], documents: [null, null, null] }],
    ["a list of another length", { ids: ["a"], documents: [] }],
    ["no list of what was asked for", { ids: ["a"], documents: null }],
  ])("an answer with %s is not Chroma's", (_what, body) => {
    expect(() => recordsOfGet(body, include("documents"), 2)).toThrow("The answer is not one of Chroma.");
  });

  test("metadata that is no object is not Chroma's either, and ids are bounded by themselves", () => {
    expect(() => recordsOfGet({ ids: ["a"], metadatas: [[1]] }, include("metadatas"), 1)).toThrow("not one of Chroma");
    expect(idsOf({ ids: ["a"] }, 1)).toEqual(["a"]);
    expect(() => idsOf({ ids: ["a", "b"] }, 1)).toThrow("not one of Chroma");
  });
});

describe("the rows of a query", () => {
  const body = { ids: [["a", "b"], ["c"]], distances: [[0, 1.5], [null]] };

  test("come embedding by embedding, numbered from 1 where there are several", () => {
    const { rows } = rowsOfQuery(body, include("distances"), { embeddings: 2, results: 2 });
    expect(rows.map((row) => Array.from(row.values()))).toEqual([
      [1, "a", 0],
      [1, "b", 1.5],
      [2, "c", null],
    ]);
    const one = rowsOfQuery({ ids: [["a"]] }, include(), { embeddings: 1, results: 1 });
    expect(plain(one.rows)).toEqual([[["id", "a"]]]);
  });

  test("an answer for another number of embeddings, or with more results, is not Chroma's", () => {
    for (const asked of [
      { embeddings: 1, results: 2 },
      { embeddings: 3, results: 2 },
      { embeddings: 2, results: 1 },
    ]) {
      expect(() => rowsOfQuery(body, include("distances"), asked)).toThrow("not one of Chroma");
    }
    expect(() => rowsOfQuery({ ids: [["a"]] }, include("documents"), { embeddings: 1, results: 1 })).toThrow();
  });
});

describe("cells", () => {
  test("a key a record lacks is no cell, and a value with a long integer goes with its text", () => {
    const { rows } = recordsOfGet(
      parseExact('{"ids":["a","b"],"metadatas":[{"n":[9007199254740993]},{"m":null}]}'),
      include("metadatas"),
      2,
    );
    const texts: JsonCellText[] = [];
    expect(cellsOf(rows, ["id", "n", "m"], 5, texts)).toEqual([
      ["a", ["9007199254740993"], undefined],
      ["b", undefined, null],
    ]);
    expect(texts).toEqual([{ row: 5, column: 1, text: "[9007199254740993]" }]);
  });

  test("more than 2,000,000 are not made", () => {
    const rows = Array.from({ length: 10_000 }, () => new Map([["id", "a"]]));
    const names = (count: number) => Array.from({ length: count }, (_, at) => String(at));
    expect(cellsOf(rows, names(200), 0, [])).toHaveLength(10_000);
    expect(() => cellsOf(rows, names(201), 0, [])).toThrow("make more than 2,000,000 cells");
  });
});
