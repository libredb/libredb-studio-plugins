/** A table over time: what is asked for, a column for each series, and what a table holds. */
import { describe, expect, test } from "bun:test";
import { readRequest, type RequestOf } from "../../src/request";
import { readSteps } from "../../src/steps";
import { refused, scripted } from "../helpers/scripted";

const NOW = BigInt("1798754645000000000");
const QUERY = "# since=1h step=5m\n* | stats by (app) count() n";
const all = { maxRows: 300_000, maxBytes: 1_000_000_000, measure: () => 1 };
type Series = { metric: object; values: readonly unknown[] };
const matrix = (...result: readonly Series[]) => ({ status: "success", data: { resultType: "matrix", result } });
const series = (metric: object, ...values: readonly unknown[]): Series => ({
  metric,
  values: values.map((value, at) => [1_798_751_100 + at * 300, value]),
});

async function run(steps: unknown, text = QUERY, timeRange?: unknown) {
  const { send, requests } = scripted({ steps, timeRange });
  const read = await readSteps(send, readRequest(text, NOW) as RequestOf<"steps">);
  const { rows } = await read.source.next(all);
  return {
    columns: read.source.columns.map(({ name }) => name),
    rows,
    requests,
    pageApplied: read.pageApplied,
    messages: (read.warnings ?? []).map(({ message }) => message),
  };
}

describe("what is asked for", () => {
  test("is the range, its step, and a filter that keeps what is outside of it out", async () => {
    const { requests } = await run(matrix());
    expect(requests).toEqual([
      {
        route: "steps",
        params: {
          query: QUERY,
          step: "300000ms",
          start: "2026-12-31T21:04:05.000000000Z",
          end: "2026-12-31T22:04:05.000000000Z",
          extra_filters: "_time:[2026-12-31T21:04:05.000000000Z, 2026-12-31T22:04:05.000000000Z)",
        },
      },
    ]);
  });

  test("is the query's own range as the server read it, up to the last time there is", async () => {
    const own = { start: "2026-12-31T08:00:00Z", end: "2262-04-11T23:47:16.854775807Z", hasTimeFilter: true };
    const { requests, messages } = await run(matrix(), "# step=1h\n_time:>=2026-12-31T08:00:00Z | count()", own);
    expect(requests.map(({ route }) => route)).toEqual(["timeRange", "steps"]);
    expect(requests[1]?.params).toMatchObject({
      start: "2026-12-31T08:00:00.000000000Z",
      end: "2262-04-11T23:47:16.854775807Z",
      extra_filters: "_time:[2026-12-31T08:00:00.000000000Z, 2262-04-11T23:47:16.854775807Z)",
    });
    expect(messages).toEqual(["The server answers no row from 2026-12-31T08:00:00Z on."]);
  });

  test("is no filter where the query moves the times of its lines", async () => {
    const { requests } = await run(matrix(), "# since=1h step=1h\noptions(time_offset=1h) * | count()");
    expect(Object.keys(requests[0]?.params ?? {})).toEqual(["query", "step", "start", "end"]);
  });

  test("is the last hour where nothing states a range, and that is said", async () => {
    const { messages } = await run(matrix(), "# step=5m\n* | count()");
    expect(messages).toEqual([expect.stringContaining("No range is written, so the last hour is read, from 2026-")]);
  });
});

test("no row names the range that was read", async () => {
  const { rows, messages } = await run(matrix());
  expect([rows, messages]).toEqual([
    [],
    ["The server answers no row between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z."],
  ]);
});

test("a row for each time, a column for each series, and none where a series has no value", async () => {
  const { columns, rows, pageApplied, messages } = await run(
    matrix(
      series({ __name__: "n", env: "prod", app: 'a"b' }, "5", "7"),
      { metric: { __name__: "n" }, values: [[1_798_750_800.25, "1.5"]] },
      series({ app: "x" }, "NaN"),
    ),
  );
  expect(columns).toEqual(["time", 'n {app="a\\"b", env="prod"}', "n", 'value {app="x"}']);
  expect(rows).toEqual([
    ["2026-12-31T21:00:00.250Z", undefined, 1.5, undefined],
    ["2026-12-31T21:05:00.000Z", 5, undefined, "NaN"],
    ["2026-12-31T21:10:00.000Z", 7, undefined, undefined],
  ]);
  expect([pageApplied, messages]).toEqual([false, []]);
});

test.each<[string, string | number]>([
  ["0.0000001", 1e-7],
  ["1e21", 1e21],
  ["-3", -3],
  ["9007199254740991", 9007199254740991],
  ["9007199254740993", "9007199254740993"],
  ["3000000000000000000000", "3000000000000000000000"],
  ["+Inf", "+Inf"],
  ["[1,2]", "[1,2]"],
  ["", ""],
  [" ", " "],
])("the value %j is %p", async (text, value) => {
  expect((await run(matrix(series({}, text)))).rows[0]?.[1]).toBe(value);
});

test("two series of one name are two columns, and a long name is cut", async () => {
  const long = { __name__: "n".repeat(400) };
  const { columns } = await run(matrix(series({ a: "1" }, "1"), series({ a: "1" }, "2"), series(long, "1")));
  expect(new Set(columns).size).toBe(4);
  expect(columns[3]).toBe(`${"n".repeat(300)}...`);
});

describe("what a table holds", () => {
  const many = (count: number, points = 1) =>
    Array.from({ length: count }, (_, at) => series({ app: String(at) }, ...Array.from({ length: points }, () => "1")));

  test("is a thousand columns and 250,000 cells", async () => {
    expect((await run(matrix(...many(999)))).messages).toEqual([]);
    const wide = await run(matrix(...many(1_000)));
    expect([wide.columns.length, wide.messages]).toEqual([
      1_000,
      [expect.stringContaining("The first 999 of 1,000 series are shown")],
    ]);
    const long = await run(matrix(...many(3, 100_000)));
    expect([long.columns.length, long.messages]).toEqual([3, [expect.stringContaining("The first 2 of 3 series")]]);
    await expect(run(matrix(...many(1, 250_001)))).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "One series has more than 250,000 points, the most a table holds. Write a longer step or a shorter range.",
    });
  });

  test("is as many rows as the first line says", async () => {
    const { rows, messages } = await run(matrix(...many(1, 12)), "# since=1h step=5m limit=5\n* | count()");
    expect([rows.length, messages]).toEqual([5, ["The first 5 of 12 rows are shown, as limit says."]]);
  });
});

describe("an answer that is none", () => {
  test.each<[string, unknown]>([
    ["nothing", {}],
    ["an error", { status: "error" }],
    ["another form", { status: "success", data: { resultType: "vector", result: [] } }],
    ["no list", { status: "success", data: { resultType: "matrix", result: {} } }],
    ["a series without values", matrix({ metric: {} } as never)],
    ["a label that is no text", matrix(series({ a: 1 }, "1"))],
    ["a time that is none", matrix({ metric: {}, values: [["1", "1"]] })],
    ["a time outside of the calendar", matrix({ metric: {}, values: [[1e15, "1"]] })],
    ["a value that is none", matrix(series({}, 5))],
  ])("%s", async (_what, steps) => {
    await expect(run(steps)).rejects.toThrow("not one of VictoriaLogs");
  });
});

test("a query without | stats is told what to add", async () => {
  const said = '{"status":"error","errorType":"422","error":"missing `| stats ...` pipe in the query [*]"}';
  await expect(run(refused(422, "steps", said))).rejects.toMatchObject({
    kind: "query",
    message: "step asks for a table over time, and this query has no | stats at its end. Add one, or take step out.",
  });
});
