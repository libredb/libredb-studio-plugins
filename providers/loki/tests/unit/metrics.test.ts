/** The answers of a metric query as tables. */
import { describe, expect, test } from "bun:test";
import { readMetric } from "../../src/metrics";
import type { RequestOf } from "../../src/request";
import { answered, scripted } from "../helpers/scripted";

const INSTANT: RequestOf<"instant"> = { form: "instant", query: 'sum(rate({a="b"}[5m]))', time: BigInt(7) };
const RANGE: RequestOf<"range"> = {
  form: "range",
  query: INSTANT.query,
  start: BigInt(1),
  end: BigInt(9),
  stepMs: 1_500,
};
type Labels = Readonly<Record<string, string>>;
const vector = (...series: readonly (readonly [Labels, number, string])[]) => ({
  resultType: "vector",
  result: series.map(([metric, time, value]) => ({ metric, value: [time, value] })),
});
const matrix = (...series: readonly (readonly [Labels, readonly (readonly [number, string])[]])[]) => ({
  resultType: "matrix",
  result: series.map(([metric, values]) => ({ metric, values })),
});
const read = async (data: unknown, more: { readonly limit?: number } = {}, form: "instant" | "range" = "instant") => {
  const request = form === "instant" ? { ...INSTANT, ...more } : { ...RANGE, ...more };
  const { source, pageApplied, warnings = [] } = await readMetric(async () => answered(data), request);
  const { rows } = await source.next({ maxRows: 1e6, maxBytes: 1e9, measure: () => 1 });
  expect(pageApplied).toBeFalse();
  expect(source.rowCount).toBe(rows.length);
  return { columns: source.columns.map(({ name }) => name), rows, said: warnings.map(({ message }) => message) };
};

test("one request, with the step in seconds", async () => {
  const { send, requests } = scripted({ query: vector(), queryRange: matrix() });
  await readMetric(send, INSTANT);
  await readMetric(send, RANGE);
  expect(requests).toEqual([
    { route: "query", params: { query: INSTANT.query, time: "7" } },
    { route: "queryRange", params: { query: INSTANT.query, start: "1", end: "9", step: "1.5" } },
  ]);
});

describe("one instant", () => {
  test("is a row for each series, its labels by name", async () => {
    const data = vector(
      [{ level: "error", app: "shop" }, 1_798_754_645.123, "0.5"],
      [{ zone: "a" }, 1_798_754_645, "3"],
    );
    expect(await read(data)).toEqual({
      columns: ["time", "app", "level", "zone", "value"],
      rows: [
        ["2026-12-31T22:04:05.123Z", "shop", "error", undefined, 0.5],
        ["2026-12-31T22:04:05.000Z", undefined, undefined, "a", 3],
      ],
      said: [],
    });
  });

  test("keeps what is no number as the server's word", async () => {
    const data = vector(
      [{ a: "1" }, 1, "NaN"],
      [{ a: "2" }, 1, "+Inf"],
      [{ a: "3" }, 1, "-Inf"],
      [{ a: "4" }, 1, "1e-7"],
    );
    expect((await read(data)).rows.map((row) => row[2])).toEqual(["NaN", "+Inf", "-Inf", 1e-7]);
  });

  test("gives a label called like a column a name of its own", async () => {
    const odd = JSON.parse('{"__proto__":"p","constructor":"c","time":"t","value":"v"}') as Labels;
    expect(await read(vector([odd, 1, "1"]))).toMatchObject({
      columns: ["time", "__proto__", "constructor", "time (2)", "value (2)", "value"],
      rows: [["1970-01-01T00:00:01.000Z", "p", "c", "t", "v", 1]],
    });
  });

  test("of a number alone is that number, without its time, which is none", async () => {
    expect(await read({ resultType: "scalar", result: [-9_026_274_223_536, "2"] })).toEqual({
      columns: ["value"],
      rows: [[2]],
      said: [],
    });
  });

  test("without a series is no row", async () => {
    expect((await read(vector())).rows).toEqual([]);
    expect((await read({ resultType: "vector", result: null })).rows).toEqual([]);
  });

  test("shows as many rows as limit says", async () => {
    const data = vector(...Array.from({ length: 300 }, (_, at) => [{ n: String(at) }, 1, "1"] as const));
    const { rows, said } = await read(data, { limit: 50 });
    expect([rows.length, said]).toEqual([50, ["The first 50 of 300 rows are shown, as limit says."]]);
    expect((await read(data, { limit: 300 })).said).toEqual([]);
  });

  test("holds 250,000 cells", async () => {
    const data = vector(...Array.from({ length: 1_000 }, (_, at) => [{ [`l${at % 500}`]: "v" }, 1, "1"] as const));
    const { rows, said } = await read(data);
    expect(rows).toHaveLength(498);
    expect(said[0]).toStartWith("The first 498 of 1,000 series are shown");
  });

  test("with more labels than a table has columns is refused", async () => {
    const labels = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`l${at}`, "v"]));
    expect((await read(vector([labels(998), 1, "1"]))).columns).toHaveLength(1_000);
    await expect(read(vector([labels(999), 1, "1"]))).rejects.toMatchObject({ kind: "byte-budget-refusal" });
  });
});

describe("a range", () => {
  test("is a row for each instant and a column for each series, an instant it lacks absent", async () => {
    const data = matrix(
      [
        { level: "info", app: "shop" },
        [
          [60, "1"],
          [120.5, "2"],
        ],
      ],
      [
        { app: "bank" },
        [
          [0, "5"],
          [60, "NaN"],
        ],
      ],
    );
    expect(await read(data, {}, "range")).toEqual({
      columns: ["time", '{app="shop", level="info"}', '{app="bank"}'],
      rows: [
        ["1970-01-01T00:00:00.000Z", undefined, 5],
        ["1970-01-01T00:01:00.000Z", 1, "NaN"],
        ["1970-01-01T00:02:00.500Z", 2, undefined],
      ],
      said: [],
    });
  });

  test("names a series by its labels, cut, and no two the same", async () => {
    const long = (end: string) => ({ a: `${"x".repeat(400)}${end}` });
    const { columns } = await read(
      matrix([{}, []], [{ a: 'q"\\\n' }, []], [long("1"), []], [long("2"), []]),
      {},
      "range",
    );
    expect(columns.slice(0, 3)).toEqual(["time", "value", '{a="q\\"\\\\\\n"}']);
    expect(columns[3]).toHaveLength(303);
    expect(columns[3]).toEndWith("...");
    expect(new Set(columns).size).toBe(5);
  });

  const series = (count: number, instants: number) =>
    matrix(
      ...Array.from(
        { length: count },
        (_, at) =>
          [{ n: String(at) }, Array.from({ length: instants }, (_each, second) => [second, "1"] as const)] as const,
      ),
    );

  test("holds a thousand columns and 250,000 cells, and says how many series are left out", async () => {
    const wide = await read(series(1_001, 1), {}, "range");
    expect(wide.columns).toHaveLength(1_000);
    expect(wide.said).toEqual([
      "The first 999 of 1,001 series are shown: a table holds 1,000 columns and 250,000 cells. Take fewer series with sum by, or a longer step.",
    ]);
    const long = await read(series(101, 2_500), {}, "range");
    expect([long.columns.length, long.rows.length]).toEqual([101, 2_500]);
    expect(long.said).toHaveLength(1);
    expect((await read(series(100, 2_500), {}, "range")).said).toEqual([]);
  });

  test("whose first series alone passes the cells is refused", async () => {
    await expect(read(series(1, 250_001), {}, "range")).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "One series has more than 250,000 points, the most a table holds. Write a longer step or a shorter range.",
    });
  });

  test("shows as many rows as limit says", async () => {
    const { rows, said } = await read(series(2, 300), { limit: 1 }, "range");
    expect([rows.length, said]).toEqual([1, ["The first row of 300 is shown, as limit says."]]);
  });
});

describe("an answer that is none of Loki's", () => {
  test.each<[string, "instant" | "range", unknown]>([
    ["lines for an instant", "instant", { resultType: "streams", result: [] }],
    ["a matrix for an instant", "instant", matrix()],
    ["a vector for a range", "range", vector()],
    ["nothing", "instant", undefined],
    ["a type named like a member of every object", "instant", { resultType: "constructor", result: [] }],
    ["a value that is no text", "instant", { resultType: "vector", result: [{ metric: {}, value: [1, 1] }] }],
    ["a value that is no number", "instant", vector([{}, 1, "abc"])],
    ["an empty value", "instant", vector([{}, 1, ""])],
    ["a time that is no number", "instant", { resultType: "vector", result: [{ metric: {}, value: ["1", "1"] }] }],
    ["a time outside of the calendar", "instant", vector([{}, 1e15, "1"])],
    ["a point that is none", "instant", { resultType: "vector", result: [{ metric: {} }] }],
    ["a label that is no text", "instant", { resultType: "vector", result: [{ metric: { a: 1 }, value: [1, "1"] }] }],
    ["labels that are none", "instant", { resultType: "vector", result: [{ metric: [], value: [1, "1"] }] }],
    ["a scalar that is none", "instant", { resultType: "scalar", result: "2" }],
    ["values that are none", "range", { resultType: "matrix", result: [{ metric: {}, values: 5 }] }],
  ])("%s", async (_what, form, data) => {
    await expect(read(data, {}, form)).rejects.toThrow("The answer is not one of Loki.");
  });
});

test("the server's own words are handed on", async () => {
  const { warnings } = await readMetric(async () => answered(vector(), ["a part did not answer"]), INSTANT);
  expect(warnings).toEqual([{ message: "a part did not answer" }]);
});
