/** The closed table of what may be asked, and that an editor's text or a name cannot leave its place in an address. */
import { describe, expect, test } from "bun:test";
import { LOKI_ROUTES, targetOf } from "../../src/routes";

test("the table is these nine addresses", () => {
  const table = Object.entries(LOKI_ROUTES).map(([name, { path, takes }]) => [name, path, takes.join(" ")]);
  expect(table).toEqual([
    ["queryRange", "query_range", "query start end limit direction step"],
    ["query", "query", "query time"],
    ["labels", "labels", "start end query"],
    ["labelValues", "label/{name}/values", "start end"],
    ["series", "series", "match[] start end"],
    ["detectedFields", "detected_fields", "query start end"],
    ["detectedLabels", "detected_labels", "start end"],
    ["buildInfo", "status/buildinfo", ""],
    ["limits", "drilldown-limits", ""],
  ]);
  expect(Object.isFrozen(LOKI_ROUTES)).toBeTrue();
});

test("a request has its path and its parameters in the order they were given", () => {
  const { path, params } = targetOf({ route: "labels", params: { start: "1", end: "2" } });
  expect([path, params.toString()]).toEqual(["/loki/api/v1/labels", "start=1&end=2"]);
  expect(targetOf({ route: "labelValues", label: "app" }).path).toBe("/loki/api/v1/label/app/values");
  expect(targetOf({ route: "buildInfo" }).path).toBe("/loki/api/v1/status/buildinfo");
});

describe("a text of the editor", () => {
  test.each([
    '{app="shop"} |= "a&limit=1"',
    '{app="shop"} |= "%26limit%3D1"',
    '{app="shop"} # &limit=1#x',
    '{app="shop"} |= "a+b c"',
    '# since=6h\r\n{app="shop"}\n?limit=1',
    '{app="\u015fe\u{1f600}"}',
  ])("%j comes back whole as the value of query, and adds no parameter", (query) => {
    const { path, params } = targetOf({ route: "query", params: { query, time: "7" } });
    const url = new URL(`http://loki.example${path}?${params}`);
    expect([...url.searchParams]).toEqual([
      ["query", query],
      ["time", "7"],
    ]);
    expect([url.pathname, url.hash]).toEqual(["/loki/api/v1/query", ""]);
  });
});

describe("the name of a label", () => {
  test.each(["a/b", "..", ".", "%2f", "", "a b", "1a", "a-b", "a.b", "\u015f", "a\n", "a?b", "a#b"])(
    "%j is refused before it is sent",
    (label) => {
      expect(() => targetOf({ route: "labelValues", label })).toThrow(
        "is not the name of a label: letters, digits and underscores, not starting with a digit. Nothing was sent.",
      );
    },
  );

  test("is shown without the signs that are drawn as nothing, and cut", () => {
    expect(() => targetOf({ route: "labelValues", label: `\u202e${"x".repeat(500)}` })).toThrow(
      `"\\u202e${"x".repeat(63)}" is not the name`,
    );
  });

  test.each(["app", "_a1", "__tenant_id__", "constructor", "__proto__"])("%s is taken", (label) => {
    expect(targetOf({ route: "labelValues", label }).path).toBe(`/loki/api/v1/label/${label}/values`);
  });
});

test("a parameter or a name the route does not take is a defect of the package", () => {
  expect(() => targetOf({ route: "query", params: { limit: "1" } })).toThrow("takes no parameter limit");
  expect(() => targetOf({ route: "labels", label: "app" })).toThrow("asked with a wrong name");
  expect(() => targetOf({ route: "labelValues" })).toThrow("asked with a wrong name");
});
