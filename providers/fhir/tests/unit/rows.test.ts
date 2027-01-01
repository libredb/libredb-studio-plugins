/** Records as rows: what each element shows, and that nothing of one is changed or left out without a word. */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, type JsonCellText } from "@libredb/provider-sdk/calls";
import { type JsonObject, parseWritten } from "../../src/answer";
import { createColumns } from "../../src/columns";
import { cellsOf, foundRow, versionRow } from "../../src/rows";
import { elementsOf } from "../../src/values";

const parsed = (json: string) => parseWritten(json) as JsonObject;

/** The cells of `rows` by their column, with the texts of those whose numbers are shown as texts. */
function shown(rows: readonly JsonObject[], weight = 0) {
  const columns = createColumns();
  const names = columns.add(rows).map(({ name }) => name);
  const texts: JsonCellText[] = [];
  const textPlaces = new Set<number>();
  const cells = cellsOf(rows, { names, firstRow: 0, weight, texts, textPlaces });
  return { names, cells, texts, textPlaces: [...textPlaces] };
}

describe("a record a search found", () => {
  test("has a column for each element, its kind and id first, and none for the whole", () => {
    const row = foundRow(
      parsed('{"birthDate":"1961","_birthDate":{"id":"x"},"id":"p1","resourceType":"Patient"}'),
      false,
    );
    expect(shown([row])).toMatchObject({
      names: ["resourceType", "id", "birthDate", "_birthDate"],
      cells: [["Patient", "p1", "1961", { id: "x" }]],
    });
  });

  test("says that it was included", () => {
    const rows = [foundRow({ resourceType: "A", id: "1" }, false), foundRow({ resourceType: "B", id: "2" }, true)];
    expect(shown(rows)).toMatchObject({
      names: ["_searchMode", "resourceType", "id"],
      cells: [
        [undefined, "A", "1"],
        ["include", "B", "2"],
      ],
    });
  });

  test("keeps every digit, in a short form, in JSON and by itself", () => {
    const row = foundRow(
      parsed('{"valueQuantity":{"value":6.30},"a":6.30,"b":{"c":[1.50,12345678.1234567890]},"d":7,"e":2.5,"f":1e2}'),
      false,
    );
    const { cells, texts } = shown([row]);
    expect(cells[0]).toEqual(["6.30", "6.30", { c: ["1.50", "12345678.1234567890"] }, 7, 2.5, "1e2"]);
    expect(texts).toEqual([{ row: 0, column: 2, text: '{"c":[1.50,12345678.1234567890]}' }]);
  });

  test("shows a narrative as its length, and a text that is none as it is", () => {
    const narrative = { status: "generated", div: `<div>${"x".repeat(1_193)}</div>` };
    expect(foundRow({ text: narrative }, false)).toEqual({ text: "(narrative, 1,204 characters)" });
    expect(foundRow({ text: { ...narrative, extension: [] } }, false).text).toHaveProperty("div");
    expect(foundRow({ text: "plain" }, false)).toEqual({ text: "plain" });
    expect(elementsOf({ text: narrative })).toEqual({ text: narrative });
  });

  test("has an element of any name as its own", () => {
    const row = foundRow(parsed('{"__proto__":{"a":1},"constructor":"x","valueString":"y"}'), false);
    expect(Object.keys(row)).toEqual(["__proto__", "constructor", "valueString"]);
    expect(shown([row]).cells[0]).toEqual([{ a: 1 }, "x", "y"]);
  });
});

describe("the bytes of a picture or a document", () => {
  const bytes = Buffer.alloc(3_000_000, 7).toString("base64");
  test("are shown as their size, wherever they stand, also in a single record", () => {
    const record = { content: [{ attachment: { contentType: "image/png", data: bytes } }], valueBase64Binary: bytes };
    const size = "(base64, 2.86 MB)";
    const small = { content: [{ attachment: { contentType: "image/png", data: size } }], valueBase64Binary: size };
    expect(elementsOf(record)).toEqual(small);
    expect(foundRow(record, false)).toEqual(small);
  });

  test("are shown where they are few, and a text that is none is never taken for some", () => {
    const record = { data: "a".repeat(1_024), other: bytes, valueString: bytes, photo: [{ data: "é".repeat(2_000) }] };
    expect(elementsOf(record)).toBe(record);
  });
});

describe("a version", () => {
  const record = {
    resourceType: "Patient",
    id: "p1",
    meta: { versionId: "2", lastUpdated: "2026-01-02" },
    text: { div: "x" },
  };
  const entry = (method?: string, status?: string, rest: object = {}) => ({
    ...(method === undefined ? {} : { request: { method } }),
    response: { ...(status === undefined ? {} : { status }), ...rest },
  });

  test.each([
    ["PUT", "200 OK", "changed"],
    ["POST", "201 Created", "created"],
    ["PUT", "201", "created"],
    ["PATCH", "200", "changed"],
    ["PUT", undefined, "changed"],
    ["POST", undefined, "created"],
  ])("%s with %s is %s", (method, status, change) => {
    expect(versionRow(entry(method, status), record)).toEqual({
      versionId: "2",
      lastUpdated: "2026-01-02",
      change,
      ...record,
    });
  });

  test("whose entry does not say what happened has no change, and keeps its elements as they are", () => {
    for (const silent of [{}, entry("GET", "200"), entry(undefined, "200")]) {
      expect(versionRow(silent, record)).toEqual({ versionId: "2", lastUpdated: "2026-01-02", ...record });
    }
  });

  test("that is a deletion has its number and its time from the entry, where they are stated", () => {
    const stated = entry("DELETE", "204", { etag: 'W/"3"', lastModified: "2026-01-03" });
    expect(versionRow(stated, undefined)).toEqual({ versionId: "3", lastUpdated: "2026-01-03", change: "deleted" });
    expect(versionRow(entry("DELETE", "410"), undefined)).toEqual({ change: "deleted" });
  });
});

describe("the columns", () => {
  test("of a later part follow those of the first", () => {
    const columns = createColumns();
    expect(columns.add([{ b: 1, id: "1" }])).toEqual([{ name: "id" }, { name: "b" }]);
    expect(columns.add([{ id: "2", a: 1, resourceType: "A" }])).toEqual([{ name: "resourceType" }, { name: "a" }]);
    expect(columns.names()).toEqual(["id", "b", "resourceType", "a"]);
  });

  test("are a thousand at most", () => {
    const wide = Object.fromEntries(Array.from({ length: 1_001 }, (_, at) => [`e${at}`, 1]));
    expect(() => createColumns().add([wide])).toThrow("more than 1,000 different elements");
  });
});

test("a list with more items than a grid is built for is shown as its text", () => {
  const items = Array.from({ length: 200_000 }, (_, at) => ({ at }));
  const { cells, textPlaces } = shown([{ id: "1", items }], BATCH_MAX_BYTES);
  expect(cells[0]?.[1]).toBe(JSON.stringify(items));
  expect(textPlaces).toEqual([1]);
});
