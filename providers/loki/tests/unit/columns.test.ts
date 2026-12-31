/** The columns of lines that share no labels. */
import { describe, expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import type { LineRow } from "../../src/cursor";

type Entries = readonly (readonly [string, string])[];
const row = (stream: Entries, metadata: Entries = [], parsed: Entries = []): LineRow => ({
  ns: 1n,
  line: "text",
  stream,
  metadata,
  parsed,
});
const names = (columns: ReturnType<typeof createColumns>) => columns.fixed.map(({ name }) => name);

test("time and line come first, then the labels in the order of their groups", () => {
  const columns = createColumns();
  expect(names(columns)).toEqual(["time", "line"]);
  const brought = columns.add([
    row([["app", "a"], ["env", "b"]], [["trace_id", "c"]], [["ms", "1"]]),
    row([["app", "a"], ["pod", "p"]]),
  ]);
  expect(brought.map(({ name }) => name)).toEqual(["app", "env", "trace_id", "ms", "pod"]);
  expect(columns.add([row([["app", "x"]])])).toEqual([]);
  expect(columns.add([row([["app", "x"]], [["later", "y"]])])).toEqual([{ name: "later" }]);
});

test("a row is its time with nine digits, its line and a cell for each label it has", () => {
  const columns = createColumns();
  const rows = [row([["app", "a"]], [["k", "1"]]), row([["app", "a"]])];
  columns.add(rows);
  expect(rows.map((each) => columns.cells(each))).toEqual([
    ["1970-01-01T00:00:00.000000001Z", "text", "a", "1"],
    ["1970-01-01T00:00:00.000000001Z", "text", "a", undefined],
  ]);
});

test("a label named like another thing is a cell like any other", () => {
  const columns = createColumns();
  const odd = row([["__proto__", "p"], ["constructor", "c"]], [["line", "l"], ["time", "t"]]);
  expect(columns.add([odd]).map(({ name }) => name)).toEqual(["__proto__", "constructor", "line (2)", "time (2)"]);
  expect(columns.cells(odd).slice(2)).toEqual(["p", "c", "l", "t"]);
});

test("a name that stands in two groups of a line keeps the first", () => {
  const columns = createColumns();
  const twice = row([["app", "stream"]], [["app", "metadata"]], [["app", "parsed"]]);
  expect(columns.add([twice])).toEqual([{ name: "app" }]);
  expect(columns.cells(twice)[2]).toBe("stream");
});

describe("a thousand columns", () => {
  const labels = (count: number): Entries => Array.from({ length: count }, (_, at) => [`l${at}`, "v"] as const);

  test("are 998 labels, and one more is refused", () => {
    expect(createColumns().add([row(labels(998))])).toHaveLength(998);
    expect(() => createColumns().add([row(labels(999))])).toThrow(
      "These lines have more than 1,000 different labels. Keep the ones to read, for example with | keep level, msg.",
    );
  });
});
