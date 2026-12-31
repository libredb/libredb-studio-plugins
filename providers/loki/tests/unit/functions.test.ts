/** The queries Studio writes for a value of the tree: that they read what was clicked, whatever it is called. */
import { describe, expect, test } from "bun:test";
import { LOKI_FUNCTIONS, lokiSelect, lokiTable, matcherOf } from "../../src/functions";
import { isLogQuery, readRequest } from "../../src/request";

test("both read the last day, and Generate Query shows where a text goes", () => {
  expect(lokiTable(["app", "shop"])).toBe('# since=24h\n{app="shop"}');
  expect(lokiSelect(["app", "shop"])).toBe(
    '# since=24h\n{app="shop"} |= ""\n# Add | json or | logfmt to read the fields of a line.',
  );
  expect(Object.keys(LOKI_FUNCTIONS.loki)).toEqual(["lokiTable", "lokiSelect"]);
});

describe("a value cannot end its string", () => {
  test.each([
    'a "quoted" one',
    "back\\slash",
    "two\nlines\r\tand a tab",
    '"} |= "',
    '"}\n# since=1s',
    "\u015f \u{1f600}",
    "\u0000\u007f\u2028",
    "`",
  ])("%j", (value) => {
    const query = lokiTable(["app", value]);
    expect(query.split("\n")).toHaveLength(2);
    const written = /^\{app=(".*")\}$/.exec(query.split("\n")[1] ?? "")?.[1] ?? "";
    expect(JSON.parse(written)).toBe(value);
    expect(isLogQuery(query)).toBeTrue();
    expect(readRequest(query, BigInt(10) ** BigInt(18))).toMatchObject({ form: "lines", rangeStated: true });
  });

  test("and what is drawn as nothing is written as LogQL's own escape", () => {
    expect(matcherOf("app", "a\u202eb\u{e0041}")).toBe('{app="a\\u202eb\\U000e0041"}');
  });
});

test("a path that is no label with a value is refused", () => {
  for (const path of [[], ["app"], ["app", "a", "b"], ["a-b", "x"], ['a="x"} or {b', "x"]]) {
    expect(() => lokiTable(path)).toThrow("Nothing was sent.");
    expect(() => lokiSelect(path)).toThrow("Nothing was sent.");
  }
});
