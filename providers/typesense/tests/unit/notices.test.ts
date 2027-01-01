/** What is said of the first rows of a page, and when nothing is. */
import { describe, expect, test } from "bun:test";
import { aboutRows, bounded, readAtOnce } from "../../src/notices";
import { readRequest, type SearchRequest } from "../../src/request";

const request = (members: object = {}) =>
  readRequest(JSON.stringify({ search: { collection: "b", q: "*", ...members } })) as SearchRequest;
const about = (members: object, rows: readonly object[], found: number, isFirstPage = true) =>
  aboutRows(request(members), { rows: rows as never, found, isFirstPage });
const ROW = { id: "1", title: "x" };
const PLACED = { ...ROW, _curated: true };
const SWITCH =
  'A curation of this collection placed the rows with _curated, whether they match or not, and it may hide others. "enable_curations": false switches it off.';

describe("what limit and offset leave out", () => {
  test.each<[object, number, readonly string[]]>([
    [{}, 5_000, []],
    [{ limit: 50 }, 50, []],
    [{ limit: 50 }, 10, []],
    [{ limit: 50 }, 5_000, ["5,000 documents match, and this text takes a part of them with limit."]],
    [{ offset: 3 }, 5_000, ["5,000 documents match, and this text takes a part of them with offset."]],
    [
      { limit: 2, offset: 3 },
      5_000,
      ["5,000 documents match, and this text takes a part of them with limit and offset."],
    ],
    [{ limit: 0 }, 1, ["1 document matches."]],
    [{ limit: 0 }, 5_000, ["5,000 documents match."]],
    [{ limit: 5 }, 0, []],
    [{ limit: 0 }, 0, ["No document matches."]],
  ])("%j of %d", (members, found, said) => {
    expect(about(members, [ROW], found)).toEqual(said);
    expect(about(members, [ROW], found, false)).toEqual([]);
  });
});

describe("a curated row", () => {
  test("names what placed it, on the page that shows it", () => {
    for (const isFirst of [true, false]) expect(about({}, [ROW, PLACED], 2, isFirst)).toEqual([SWITCH]);
    expect(about({}, [ROW], 2)).toEqual([]);
  });

  test("is no surprise where the text itself placed it, and no curation may have", () => {
    const pinned = { pinned_hits: "1:1" };
    expect(about(pinned, [PLACED], 1)).toEqual([
      "pinned_hits or a curation of this collection placed the rows with _curated, whether they match or not.",
    ]);
    for (const off of [false, "false"]) expect(about({ ...pinned, enable_curations: off }, [PLACED], 1)).toEqual([]);
  });
});

describe("a name in include_fields that no document has", () => {
  const NONE = ["No document here has a field that include_fields names."];

  test.each<[object, readonly object[], readonly string[]]>([
    [{ include_fields: "titel" }, [{ id: "1" }, { id: "2", _text_match: 1 }], NONE],
    [{ include_fields: "title" }, [{ id: "1" }, ROW], []],
    [{ include_fields: "id" }, [{ id: "1" }], []],
    [{ include_fields: "*" }, [{ id: "1" }], []],
    [{ include_fields: "title", exclude_fields: "title" }, [{ id: "1" }], []],
    [{ include_fields: "title" }, [], []],
    [{}, [{ id: "1" }], []],
  ])("%j", (members, rows, said) => {
    expect(about(members, rows, rows.length)).toEqual(said);
  });
});

test("the sentences about the end of a read", () => {
  expect(bounded(5_000, 1_000)).toBe(
    "5,000 documents match, and the server gives none behind the first 1,000: the key or a setting of the server bounds the hits of a search.",
  );
  expect(readAtOnce(250, "no-k")).toBe(
    "The first 250 hits of this search are all that is read, because vector_query has no k. Write one there to page through more.",
  );
});
