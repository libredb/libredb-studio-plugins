/** The queries Studio writes for a value of the tree: that they read what was clicked, whatever it is called. */
import { describe, expect, test } from "bun:test";
import { filterOf, VICTORIALOGS_FUNCTIONS, victorialogsSelect, victorialogsTable } from "../../src/functions";
import { readRequest } from "../../src/request";

test("both read the last day, and Generate Query says what goes on", () => {
  expect(victorialogsTable(["app", "shop"])).toBe('# since=24h\n{app="shop"}');
  expect(victorialogsSelect(["app", "shop"])).toBe(
    '# since=24h\n{app="shop"}\n# Add words or field:value to the filter, or | fields, | stats in the next line.',
  );
  expect(Object.keys(VICTORIALOGS_FUNCTIONS.victorialogs)).toEqual(["victorialogsTable", "victorialogsSelect"]);
});

const ODD = [
  'a "quoted" one',
  "back\\slash",
  "two\nlines\r\tand a tab",
  '"} or x',
  '"}\n# since=1s',
  '"} | delete x {"',
  "",
  "\u015f \u{1f600}",
  "\u0000\u007f\u2028",
  "`",
];

describe("a value and a name cannot end their string", () => {
  test.each(ODD)("%j", (text) => {
    const query = victorialogsTable([text, text]);
    expect(query.split("\n")).toHaveLength(2);
    const [, field = "", value = ""] = /^\{(".*")=(".*")\}$/.exec(query.split("\n")[1] ?? "") ?? [];
    expect([JSON.parse(field), JSON.parse(value)]).toEqual([text, text]);
    expect(readRequest(query, BigInt(10) ** BigInt(18))).toMatchObject({ form: "lines", rangeStated: true });
  });

  test("and what is drawn as nothing is written as LogsQL's own escape", () => {
    expect(filterOf("app", "a\u202eb\u{e0041}")).toBe('{app="a\\u202eb\\U000e0041"}');
  });
});

test.each([
  ["app", "app"],
  ["_a1", "_a1"],
  ["and", '"and"'],
  ["IN", '"IN"'],
  ["a b", '"a b"'],
  ["a-b", '"a-b"'],
  ["k8s.pod", '"k8s.pod"'],
  ["1a", '"1a"'],
  ['q"n', '"q\\"n"'],
])("the name %s is written %s", (field, written) => {
  expect(filterOf(field, "x")).toBe(`{${written}="x"}`);
});

test("a path that is no stream field with a value is refused", () => {
  for (const path of [[], ["app"], ["app", "a", "b"]]) {
    expect(() => victorialogsTable(path)).toThrow("is a stream field and one of its values. Nothing was sent.");
    expect(() => victorialogsSelect(path)).toThrow("Nothing was sent.");
  }
});
