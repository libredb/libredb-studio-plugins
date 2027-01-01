/** The columns of messages that share no fields. */
import { describe, expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import type { MessageRow } from "../../src/cursor";

const row = (...fields: (readonly [string, unknown])[]): MessageRow => ({
  ms: 1,
  key: "graylog_0/a",
  fields: new Map<string, unknown>([["timestamp", "1970-01-01T00:00:00.001Z"], ["message", "text"], ...fields]),
});
const named = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

test("time and line come first, then the fields by code point, and what Graylog adds last", () => {
  const columns = createColumns();
  expect(named(columns.fixed)).toEqual(["time", "line"]);
  const first = [
    row(["_id", "a"], ["streams", []], ["gl2_source_input", "i"], ["\u{1f600}", 1], ["zip", 1]),
    row(["\uff5e", 1], ["Zone", 1], ["gl2_message_id", "m"]),
  ];
  expect(named(columns.add(first))).toEqual([
    "Zone",
    "zip",
    "\uff5e",
    "\u{1f600}",
    "gl2_message_id",
    "gl2_source_input",
    "streams",
    "_id",
  ]);
  expect(columns.add([row(["zip", 2])])).toEqual([]);
  expect(named(columns.add([row(["gl2_later", 1], ["app", 1], ["zip", 2])]))).toEqual(["app", "gl2_later"]);
});

test("a row is its time, its message and the value of each field it has, as the server wrote it", () => {
  const columns = createColumns();
  const rows = [
    row(["a", 5], ["b", "x"], ["c", ["s1", "s2"]], ["d", true], ["e", null]),
    row(["a", "9007199254740993"]),
  ];
  columns.add(rows);
  expect(rows.map((each) => columns.cells(each))).toEqual([
    ["1970-01-01T00:00:00.001Z", "text", 5, "x", ["s1", "s2"], true, null],
    ["1970-01-01T00:00:00.001Z", "text", "9007199254740993", undefined, undefined, undefined, undefined],
  ]);
});

test("a field named like another thing is a cell like any other", () => {
  const columns = createColumns();
  const odd = row(["time", "t"], ["line", "l"], ["constructor", "c"], ["__proto__", "p"]);
  expect(named(columns.add([odd]))).toEqual(["__proto__", "constructor", "line (2)", "time (2)"]);
  expect(columns.cells(odd).slice(2)).toEqual(["p", "c", "l", "t"]);
});

test("a message without a text has an absent cell in its place", () => {
  const columns = createColumns();
  const fields = new Map([["timestamp", "x"]]);
  expect(columns.cells({ ms: 0, key: "a", fields })).toEqual(["1970-01-01T00:00:00.000Z", undefined]);
});

describe("a thousand columns", () => {
  const fields = (count: number) => row(...Array.from({ length: count }, (_, at) => [`l${at}`, "v"] as const));

  test("are 998 fields, and one more is refused", () => {
    expect(createColumns().add([fields(998)])).toHaveLength(998);
    expect(() => createColumns().add([fields(999)])).toThrow(
      "These messages have more than 1,000 different fields. Narrow the query.",
    );
  });
});
