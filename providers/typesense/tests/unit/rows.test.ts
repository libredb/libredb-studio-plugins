/** The row of a hit, and its cells. */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { type JsonObject, parseExact } from "../../src/answer";
import { cellsOf, rowOf } from "../../src/rows";

const row = (said: object, q = "river", document: JsonObject = { id: "1" }, curated = false) =>
  rowOf({ document, curated, said: said as JsonObject }, q);

describe("what the server says of a hit", () => {
  test("is beside its document, where it says something", () => {
    expect(
      row(
        {
          highlight: { t: { snippet: "<mark>river</mark>" } },
          highlights: [],
          text_match: 1_157_451,
          text_match_info: {},
          vector_distance: 0.5,
          geo_distance_meters: { geo: 12 },
        },
        "river",
        { id: "1" },
        true,
      ),
    ).toEqual({
      id: "1",
      _highlight: { t: { snippet: "<mark>river</mark>" } },
      _text_match: 1_157_451,
      _vector_distance: 0.5,
      _geo_distance_meters: { geo: 12 },
      _curated: true,
    });
  });

  test("is nothing of a hit it says nothing of", () => {
    expect(row({ highlight: {}, geo_distance_meters: { geo: 2_147_483_647 } })).toEqual({ id: "1" });
    expect(row({ geo_distance_meters: { far: 2_147_483_647, near: 3 } })).toEqual({
      id: "1",
      _geo_distance_meters: { near: 3 },
    });
  });

  test("names no match of a text where none was searched for", () => {
    expect(row({ text_match: 100 }, "*")).toEqual({ id: "1" });
    expect(row({ text_match: 0 })).toEqual({ id: "1", _text_match: 0 });
  });

  test("never stands in the place of a field of the document", () => {
    const document = { id: "1", _text_match: "mine", _curated: false };
    expect(row({ text_match: 5 }, "river", document, true)).toEqual(document);
  });
});

describe("the cells", () => {
  const cells = (rows: readonly JsonObject[], names: readonly string[], weight = 0) => {
    const [texts, textPlaces] = [[] as { row: number; column: number; text: string }[], new Set<number>()];
    return { cells: cellsOf(rows, { names, firstRow: 7, weight, texts, textPlaces }), texts, textPlaces };
  };

  test("keep every digit, with the text of a list that has such a number", () => {
    const rows = [parseExact('{"id":"1","n":18446744073709551616,"l":[9007199254740993],"f":1.5}') as JsonObject];
    expect(cells(rows, ["id", "n", "l", "f", "none"])).toEqual({
      cells: [["1", "18446744073709551616", ["9007199254740993"], 1.5, undefined]],
      texts: [{ row: 7, column: 2, text: "[9007199254740993]" }],
      textPlaces: new Set(),
    });
  });

  test("show the lists of a large row as their text", () => {
    const numbers = Array.from({ length: 400_000 }, (_, at) => 1_000_000 + at);
    const rows = [{ id: "1", v: numbers, t: "x" }];
    expect(cells(rows, ["id", "v", "t"]).textPlaces).toEqual(new Set());
    const large = cells(rows, ["id", "v", "t"], BATCH_MAX_BYTES);
    expect(large.cells[0]?.map((cell) => typeof cell)).toEqual(["string", "string", "string"]);
    expect(large.cells[0]?.[1] === JSON.stringify(numbers)).toBe(true);
    expect(large.textPlaces).toEqual(new Set([1]));
    expect(cells([{ id: "1", v: [1, 2] }], ["id", "v"], BATCH_MAX_BYTES).cells).toEqual([["1", [1, 2]]]);
  });
});
