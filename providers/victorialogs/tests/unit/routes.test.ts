/** The closed table of what may be asked, and that an editor's text cannot leave its place in a request. */
import { describe, expect, test } from "bun:test";
import { type RouteName, targetOf, VICTORIALOGS_ROUTES } from "../../src/routes";

test("the table is these eight addresses, and everything but the version is a form", () => {
  const table = Object.entries(VICTORIALOGS_ROUTES).map(([name, { path, method, takes }]) =>
    [name, method, path, ...takes].join(" "),
  );
  expect(table).toEqual([
    "query POST logsql/query query start end time",
    "steps POST logsql/stats_query_range query start end step extra_filters",
    "timeRange POST logsql/query_time_range query",
    "fields POST logsql/stream_field_names query start end",
    "values POST logsql/stream_field_values query start end field limit",
    "lineFields POST logsql/field_names query start end",
    "streams POST logsql/streams query start end limit",
    "buildInfo GET buildinfo",
  ]);
  expect(Object.isFrozen(VICTORIALOGS_ROUTES)).toBeTrue();
});

test("every address stands below /select/, and every read of logs refuses a part of the storage and has a time", () => {
  for (const route of Object.keys(VICTORIALOGS_ROUTES) as RouteName[]) {
    const { path, params } = targetOf({ route }, 1_500.2);
    expect(path).toStartWith("/select/");
    expect(params).toEqual(
      route === "buildInfo" || route === "timeRange" ? {} : { allow_partial_response: "0", timeout: "2501ms" },
    );
  }
});

describe("a text of the editor", () => {
  test.each([
    '{app="shop"} "a&limit=1"',
    '{app="shop"} "%26limit%3D1"',
    '{app="shop"} # &allow_partial_response=1#x',
    '{app="shop"} "a+b c"',
    '# since=6h\r\n{app="shop"}\n?limit=1',
    '{app="\u015fe\u{1f600}"}',
  ])("%j comes back whole as the value of query, and adds no parameter", (query) => {
    const { path, params } = targetOf({ route: "query", params: { query, time: "7" } }, 1_000);
    expect([path, [...new URLSearchParams(new URLSearchParams(params).toString())]]).toEqual([
      "/select/logsql/query",
      [
        ["query", query],
        ["time", "7"],
        ["timeout", "2000ms"],
        ["allow_partial_response", "0"],
      ],
    ]);
  });
});

test("a parameter the route does not take is a defect of the package", () => {
  for (const name of ["limit", "allow_partial_response", "timeout"]) {
    expect(() => targetOf({ route: "query", params: { [name]: "1" } }, 1_000)).toThrow(`takes no parameter ${name}`);
  }
});
