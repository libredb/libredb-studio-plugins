/** The stored text of a row with null for every nullable column it lacks (../../src/nullable). */
import { describe, expect, test } from "bun:test";
import type { CatalogEntry } from "@libredb/libredb";
import { completed, nullableColumns } from "../../src/nullable";

/** A table's entry. A column may be called as something every object has. */
const tableOf = (columns: Record<string, unknown>): CatalogEntry =>
  ({ kind: "relational", schema: { primaryKey: "id", columns: { id: "string", ...columns } } }) as CatalogEntry;

const nullable = nullableColumns(
  new Map<string, CatalogEntry>([
    ["t", tableOf({ n: "number?", toString: "string?" })],
    ["plain", tableOf({})],
    ["d", { kind: "document" }],
  ]),
);

describe("completed", () => {
  test.each([
    ["t:1", '{"id":"1"}', '{"id":"1","n":null,"toString":null}'],
    ["t:1", '{"id":"1","n":null}', '{"id":"1","n":null,"toString":null}'],
    ["t:1", '{ "id": "1", "n": 1.0, "toString": "x" }\n', '{ "id": "1", "n": 1.0, "toString": "x" }\n'],
    ["t:1", ' { "n": 9007199254740993 } \n', ' { "n": 9007199254740993 ,"toString":null}'],
    ["t:1", "{}", '{"n":null,"toString":null}'],
  ])("%s: %j is shown as %j", (key, stored, shown) => {
    expect(completed(nullable, key, stored)).toBe(shown);
  });

  test.each([
    ["t:1", "no JSON"],
    ["t:1", "[1]"],
    ["t:1", "null"],
    ["t:1", "5"],
    ["tx", "{}"], // no row of "t": there is no colon
    [":t", "{}"],
    ["plain:1", "{}"],
    ["d:1", "{}"],
    ["other:1", "{}"],
  ])("%s: %j stays as it is", (key, stored) => {
    expect(completed(nullable, key, stored)).toBe(stored);
  });
});
