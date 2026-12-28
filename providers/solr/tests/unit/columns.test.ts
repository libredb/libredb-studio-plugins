/** The columns of documents that share no schema. */
import { expect, test } from "bun:test";
import { createColumns, HIGHLIGHTING } from "../../src/columns";
import { SolrError } from "../../src/errors";

const names = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

test("a field is a column where it is first seen, in the document's order, and once", () => {
  const columns = createColumns();
  expect(
    names(
      columns.add(
        [
          { id: 1, b: 1 },
          { id: 2, a: 1 },
        ],
        false,
      ),
    ),
  ).toEqual(["id", "b", "a"]);
  expect(columns.add([{ a: 1, id: 1 }], false)).toEqual([]);
  expect(names(columns.add([{ c: 1 }], false))).toEqual(["c"]);
  expect(columns.shown()).toEqual(["id", "b", "a", "c"]);
});

test("a name of the prototype is a column like any other", () => {
  const columns = createColumns();
  const doc = JSON.parse('{"__proto__":1,"constructor":2,"toString":3}') as object;
  expect(names(columns.add([doc as never], false))).toEqual(["__proto__", "constructor", "toString"]);
});

test("the highlighting is the last column of the first batch, and keeps apart from a field of its name", () => {
  const columns = createColumns();
  expect(names(columns.add([{ id: 1 }], true))).toEqual(["id", "[highlighting]"]);
  expect(names(columns.add([{ "[highlighting]": 1, z: 1 }], true))).toEqual(["[highlighting] (2)", "z"]);
  expect(columns.shown()).toEqual(["id", HIGHLIGHTING, "[highlighting]", "z"]);
  const first = createColumns();
  expect(names(first.add([{ "[highlighting]": 1, "[highlighting] (2)": 1 }], true))).toEqual([
    "[highlighting]",
    "[highlighting] (2)",
    "[highlighting] (3)",
  ]);
});

test("a thousand columns are taken, and one more is refused", () => {
  const wide = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${at}`, at]));
  expect(createColumns().add([wide(1_000)], false)).toHaveLength(1_000);
  for (const [count, highlighted] of [
    [1_001, false],
    [1_000, true],
  ] as const) {
    expect(() => createColumns().add([wide(count)], highlighted)).toThrow(SolrError);
    expect(() => createColumns().add([wide(count)], highlighted)).toThrow("Name the ones to read in fields.");
  }
});
