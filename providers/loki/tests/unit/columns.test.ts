/** The columns of lines that share no labels. */
import { describe, expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import type { LineRow } from "../../src/cursor";

const row = (...labels: (readonly [string, string])[]): LineRow => ({ ns: BigInt(1), line: "text", labels });
const names = (columns: ReturnType<typeof createColumns>) => columns.fixed.map(({ name }) => name);

test("time and line come first, then the labels as they are seen", () => {
  const columns = createColumns();
  expect(names(columns)).toEqual(["time", "line"]);
  const brought = columns.add([row(["app", "a"], ["env", "b"]), row(["app", "a"], ["pod", "p"])]);
  expect(brought.map(({ name }) => name)).toEqual(["app", "env", "pod"]);
  expect(columns.add([row(["app", "x"])])).toEqual([]);
  expect(columns.add([row(["app", "x"], ["later", "y"])])).toEqual([{ name: "later" }]);
});

test("a row is its time with nine digits, its line and a cell for each label it has", () => {
  const columns = createColumns();
  const rows = [row(["app", "a"], ["k", "1"]), row(["app", "a"])];
  columns.add(rows);
  expect(rows.map((each) => columns.cells(each))).toEqual([
    ["1970-01-01T00:00:00.000000001Z", "text", "a", "1"],
    ["1970-01-01T00:00:00.000000001Z", "text", "a", undefined],
  ]);
});

test("a label named like another thing is a cell like any other", () => {
  const columns = createColumns();
  const odd = row(["__proto__", "p"], ["constructor", "c"], ["line", "l"], ["time", "t"]);
  expect(columns.add([odd]).map(({ name }) => name)).toEqual(["__proto__", "constructor", "line (2)", "time (2)"]);
  expect(columns.cells(odd).slice(2)).toEqual(["p", "c", "l", "t"]);
});

describe("a thousand columns", () => {
  const labels = (count: number) => row(...Array.from({ length: count }, (_, at) => [`l${at}`, "v"] as const));

  test("are 998 labels, and one more is refused", () => {
    expect(createColumns().add([labels(998)])).toHaveLength(998);
    expect(() => createColumns().add([labels(999)])).toThrow(
      "These lines have more than 1,000 different labels. Keep the ones to read, for example with | keep level, msg.",
    );
  });
});
