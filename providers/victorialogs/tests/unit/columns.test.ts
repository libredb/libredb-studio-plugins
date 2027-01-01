/** The columns of lines that share no fields. */
import { describe, expect, test } from "bun:test";
import { createColumns, inOrder } from "../../src/columns";
import type { LineRow } from "../../src/cursor";

const row = (...fields: (readonly [string, string])[]): LineRow => ({
  ns: BigInt(1),
  fields: new Map([["_time", "1970-01-01T00:00:00.000000001Z"], ...fields]),
});
const named = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

test("time and line come first, then the fields by name, and the stream last", () => {
  const columns = createColumns();
  const first = [
    row(["_stream_id", "1"], ["pod", "p"], ["_msg", "m"], ["app", "a"]),
    row(["_stream", "{}"], ["env", "b"]),
  ];
  expect(named(columns.add(first))).toEqual(["time", "line", "app", "env", "pod", "_stream", "_stream_id"]);
  expect(columns.add([row(["app", "x"])])).toEqual([]);
  expect(named(columns.add([row(["z", "x"], ["later", "y"])]))).toEqual(["later", "z"]);
});

test("fields are in the order of their code points", () => {
  expect(inOrder(["\u{1f600}", "\uff5e", "b", "_stream", "B", "_time"])).toEqual([
    "B",
    "b",
    "\uff5e",
    "\u{1f600}",
    "_stream",
  ]);
});

test("a row is its time with nine digits and a cell for each field it has", () => {
  const columns = createColumns();
  const rows = [row(["_msg", "text"], ["k", "1"]), row(["_msg", "other"])];
  columns.add(rows);
  expect(rows.map((each) => columns.cells(each))).toEqual([
    ["1970-01-01T00:00:00.000000001Z", "text", "1"],
    ["1970-01-01T00:00:00.000000001Z", "other", undefined],
  ]);
});

test("lines without a text have no column for it until one comes, and no line at all has both", () => {
  const columns = createColumns();
  expect(named(columns.add([row(["level", "info"])]))).toEqual(["time", "level"]);
  const late = row(["_msg", "text"], ["a", "1"]);
  expect(named(columns.add([late]))).toEqual(["line", "a"]);
  expect(columns.cells(late)).toEqual(["1970-01-01T00:00:00.000000001Z", undefined, "text", "1"]);
  expect(named(createColumns().add([]))).toEqual(["time", "line"]);
});

test("a field named like another thing is a cell like any other", () => {
  const columns = createColumns();
  const odd = row(["__proto__", "p"], ["constructor", "c"], ["line", "l"], ["time", "t"], ["line (2)", "m"]);
  expect(named(columns.add([odd]))).toEqual([
    "time",
    "__proto__",
    "constructor",
    "line (2)",
    "line (2) (2)",
    "time (2)",
  ]);
  expect(columns.cells(odd).slice(1)).toEqual(["p", "c", "l", "m", "t"]);
});

describe("a thousand columns", () => {
  const fields = (count: number) => row(...Array.from({ length: count }, (_, at) => [`l${at}`, "v"] as const));

  test("are shown, and one more is refused", () => {
    expect(createColumns().add([fields(999)])).toHaveLength(1_000);
    expect(() => createColumns().add([fields(1_000)])).toThrow(
      "These lines have more than 1,000 different fields. Keep the ones to read, for example with | fields _time, _msg, level.",
    );
  });
});
