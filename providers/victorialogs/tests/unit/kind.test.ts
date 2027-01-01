/** What a text of LogsQL answers, held against what the server itself made of it. */
import { describe, expect, test } from "bun:test";
import { readQuery } from "../../src/kind";
import { KIND_CORPUS, READ_AS_ROWS } from "../helpers/kind-corpus";

const kindOf = (query: string) => (readQuery(query).rowsBy === undefined ? "lines" : "rows");

describe("the kind of a query", () => {
  test.each(KIND_CORPUS.filter(([kind]) => kind !== "refused"))(
    "is %s for %j, as the server reads it",
    (kind, query) => {
      expect(kindOf(query)).toBe(READ_AS_ROWS.includes(query) ? "rows" : kind);
    },
  );

  test("of a query behind its pipes is the first pipe's that makes rows", () => {
    expect(readQuery("* | fields _time, a | stats count() | limit 3").rowsBy).toBe("stats");
    expect(readQuery("options(ignore_global_time_filter=true) *").rowsBy).toBe("ignore_global_time_filter");
    expect(readQuery("options(concurrency=2) ignore_global_time_filter").rowsBy).toBeUndefined();
    expect(readQuery("options(ignore_global_time_filter=false) *").rowsBy).toBeUndefined();
    expect(readQuery("* | nosuch").rowsBy).toBe("nosuch");
    expect(readQuery("* |").rowsBy).toBe("empty");
  });

  test("is not changed by a pipe inside of a quote, a comment or a subquery", () => {
    for (const query of ['"a | limit 1"', "* # | limit 1", "a:in(* | limit 1)", "`x | y\\`", '"a\\" | limit 1"']) {
      expect([query, kindOf(query)]).toEqual([query, "lines"]);
    }
  });

  test("is rows where no name that is kept is the time's, also where one only holds it", () => {
    for (const names of ["request_time, status", "response_time", '"start_time"', "_time_ms", "x_t*", '"x_*"']) {
      expect([names, kindOf(`* | fields ${names}`), kindOf(`* | keep ${names}`)]).toEqual([names, "rows", "rows"]);
    }
    for (const names of [
      "request_time, _time",
      '"_time"',
      "_*",
      "_t*",
      '"_ti*"',
      '"_ti"*',
      "*",
      '"*"',
      "a, _time, b",
    ]) {
      expect([names, kindOf(`* | fields ${names}`), kindOf(`* | keep ${names}`)]).toEqual([names, "lines", "lines"]);
    }
  });

  test("is rows where a quoted name with a wildcard may be the time's", () => {
    for (const pipe of ['delete "_*"', 'delete "_t"*', 'rename a as "*"', 'copy "ts_*" as "_*"']) {
      expect([pipe, kindOf(`* | ${pipe}`)]).toEqual([pipe, "rows"]);
    }
    for (const pipe of ['delete "a*"', 'copy "ts_*" as "x_*"'])
      expect([pipe, kindOf(`* | ${pipe}`)]).toEqual([pipe, "lines"]);
  });

  test("is rows where a value is another one each time a line is read", () => {
    for (const pipe of ["math now() as n", "math a + rand() as n", "eval NOW() as n"]) {
      expect([pipe, kindOf(`* | ${pipe}`)]).toEqual([pipe, "rows"]);
    }
    for (const pipe of ["math a + 1 as n", 'math "now" + 1 as n'])
      expect([pipe, kindOf(`* | ${pipe}`)]).toEqual([pipe, "lines"]);
  });

  test("is rows where an escape may hide that a pipe writes the time", () => {
    for (const pipe of [
      'rename a as "\\x5ftime"',
      'copy a "\\u005ftime"',
      'delete "\\137time"',
      'fields "\\x5ftime"',
    ]) {
      expect([pipe, kindOf(`* | ${pipe}`)]).toEqual([pipe, "rows"]);
    }
    expect(kindOf('* | extract "a=\\"<x>\\""')).toBe("lines");
  });
});

test("_time is found in a name and in a quote, and not in a comment", () => {
  for (const query of ["_time:1h", "_time:5m or x", '"_time"', "* | fields _time"]) {
    expect([query, readQuery(query).namesTime]).toEqual([query, true]);
  }
  for (const query of ["# _time:1h\nx", "time:1h", "response_time:5", "options(ignore_global_time_filter=true) *", "*"])
    expect([query, readQuery(query).namesTime]).toEqual([query, false]);
});

test("an option that allows an answer from a part of the storage is found, and the word alone is none", () => {
  const allows = (query: string) => readQuery(query).allowsPartial;
  for (const value of ["true", "1", "t", '"true"'])
    expect(allows(`options(allow_partial_response=${value}) *`)).toBeTrue();
  expect(allows("a:in(options(allow_partial_response = true) * | fields a)")).toBeTrue();
  for (const value of ["false", "0", "F"]) expect(allows(`options(allow_partial_response=${value}) *`)).toBeFalse();
  expect(allows('"allow_partial_response"')).toBeFalse();
  expect(allows("* # options(allow_partial_response=true)")).toBeFalse();
});

test("an option that moves the times is found in front of the query alone", () => {
  expect(readQuery("options(time_offset=1h) * | count()").shiftsTime).toBeTrue();
  for (const query of [
    "time_offset",
    "options(concurrency=2) time_offset",
    "a:in(options(time_offset=1h) * | fields a)",
  ]) {
    expect([query, readQuery(query).shiftsTime]).toEqual([query, false]);
  }
});

test("a query inside of the query is found, and brackets, quotes and comments alone are none", () => {
  for (const query of ["a:in(* | fields a)", "* | join by (a) (* | fields a)", "* | union (b | fields _time)"]) {
    expect([query, readQuery(query).holdsQuery]).toEqual([query, true]);
  }
  for (const query of ["a:in(b, c) | fields _time", '(a or b) "(x | y)"', "* # (a | b)", "a:in(`x | y`)"]) {
    expect([query, readQuery(query).holdsQuery]).toEqual([query, false]);
  }
});

test("a text without a token is empty", () => {
  for (const query of ["", " \t\r\n", "# since=1h", "# a\n# b\n"]) expect(readQuery(query).empty).toBeTrue();
  expect(readQuery("# a\n*").empty).toBeFalse();
});

test.each(["(", "|", '"', "'", "`", "#", "\\", '"\\', "'\\", "* | ", "a:", "\u{1f600}"])(
  "a text of %j over and over is read at once",
  (piece) => {
    const text = piece.repeat(Math.ceil(131_072 / piece.length));
    const started = performance.now();
    readQuery(text);
    expect(performance.now() - started).toBeLessThan(500);
  },
);
