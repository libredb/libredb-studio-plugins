/** A query whose answer is rows: one answer, cut in words, and its numbers told from texts. */
import { describe, expect, test } from "bun:test";
import type { RequestOf } from "../../src/request";
import { readRequest } from "../../src/request";
import { readRows } from "../../src/rows";
import { answeredLines, scripted } from "../helpers/scripted";

const NOW = BigInt("1798754645000000000");
type Row = Readonly<Record<string, string>>;
const all = { maxRows: 100_000, maxBytes: 1_000_000_000, measure: () => 1 };
const request = (text: string) => readRequest(text, NOW) as RequestOf<"rows">;
const QUERY = "# since=1h\n* | stats by (app) count()";

async function run(rows: readonly Row[], text = QUERY, partial?: boolean) {
  const send = async () => answeredLines(rows, partial);
  const { source, pageApplied, warnings = [] } = await readRows(send, request(text));
  const { rows: cells } = await source.next(all);
  return {
    columns: source.columns.map(({ name }) => name),
    cells,
    pageApplied,
    rowCount: source.rowCount,
    messages: warnings.map(({ message }) => message),
  };
}
const many = (count: number, row: (at: number) => Row = (at) => ({ n: String(at) })) =>
  Array.from({ length: count }, (_, at) => row(at));

describe("what is asked for", () => {
  test("is one answer with a row more than are shown, over the range", async () => {
    const { send, requests } = scripted({ query: [] });
    await readRows(send, request(QUERY));
    await readRows(send, request(`# since=1h limit=50\n* | stats count() # all`));
    expect(requests).toEqual([
      {
        route: "query",
        params: {
          query: `${QUERY}\n| drop_empty_fields | limit 10001`,
          time: "2026-12-31T22:04:05.000000000Z",
          start: "2026-12-31T21:04:05.000000000Z",
          end: "2026-12-31T22:04:05.000000000Z",
        },
        answers: "rows",
      },
      expect.objectContaining({
        params: expect.objectContaining({
          query: "# since=1h limit=50\n* | stats count() # all\n| drop_empty_fields | limit 51",
        }),
      }),
    ]);
  });

  test("is no range where the query's option switches it off, and nothing is said of one", async () => {
    const { send, requests } = scripted({ query: [] });
    const { warnings } = await readRows(send, request("options(ignore_global_time_filter=true) *"));
    expect([Object.keys(requests[0]?.params ?? {}), warnings]).toEqual([["query", "time"], undefined]);
  });
});

test("columns stand as their names first come, with the server's own names", async () => {
  const { columns, cells, pageApplied, rowCount, messages } = await run([
    { b: "x", _time: "2026-12-31T21:04:05Z" },
    { a: "y", b: "z" },
  ]);
  expect(columns).toEqual(["b", "_time", "a"]);
  expect(cells).toEqual([
    ["x", "2026-12-31T21:04:05Z", undefined],
    ["z", undefined, "y"],
  ]);
  expect([pageApplied, rowCount, messages]).toEqual([false, 2, []]);
});

test("no row has no column, and the range that was read is named", async () => {
  const { columns, cells, messages } = await run([]);
  expect([columns, cells, messages]).toEqual([
    [],
    [],
    ["The server answers no row between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z."],
  ]);
  const own = await run([], "# since=1h\n_time:5m | fields a");
  expect(own.messages).toEqual([expect.stringContaining(" The query's own _time filter counts too.")]);
  const assumed = await run([], "* | fields a");
  expect(assumed.messages).toEqual([expect.stringContaining("No range is written, so the last hour is read")]);
});

describe("a column is one of numbers", () => {
  test.each<[string, readonly string[], readonly (string | number)[]]>([
    [
      "where each of its texts is one",
      ["337", "-1", "0", "0.25", "9007199254740992"],
      [337, -1, 0, 0.25, 9007199254740992],
    ],
    ["beside what is none to the server", ["5", "NaN", "+Inf", "-Inf"], [5, "NaN", "+Inf", "-Inf"]],
  ])("%s", async (_what, texts, values) => {
    expect((await run(texts.map((n) => ({ n })))).cells).toEqual(values.map((value) => [value]));
  });

  test("with a cell that is not there", async () => {
    expect((await run([{ n: "1", a: "x" }, { a: "y" }])).cells).toEqual([
      [1, "x"],
      [undefined, "y"],
    ]);
  });

  test.each(["007", "1e3", "1.50", "-0", "9007199254740993", "", " 1", "x", "Infinity", "0x10", "1_0"])(
    "and not beside %j",
    async (text) => {
      expect((await run([{ n: "1" }, { n: text }])).cells).toEqual([["1"], [text]]);
    },
  );

  test("and not where none of its texts is a number", async () => {
    expect((await run([{ n: "NaN" }, { n: "NaN" }])).cells).toEqual([["NaN"], ["NaN"]]);
  });
});

describe("a cut", () => {
  const CUT =
    "The first 10,000 rows are shown, and there are more. Choose them with | sort by and | limit, or narrow the query.";

  test("at 10,000 rows, and not before", async () => {
    const whole = await run(many(10_000));
    expect([whole.cells.length, whole.messages]).toEqual([10_000, []]);
    const cut = await run(many(10_001));
    expect([cut.cells.length, cut.rowCount, cut.messages]).toEqual([10_000, 10_000, [CUT]]);
  });

  test("at the limit of the first line", async () => {
    const limited = "# since=1h limit=5\n* | uniq by (app)";
    expect((await run(many(5), limited)).messages).toEqual([]);
    const cut = await run(many(6), limited);
    expect([cut.cells.length, cut.messages]).toEqual([
      5,
      ["The first 5 rows are shown, as limit says, and there are more."],
    ]);
    const above = await run(many(10_001), "# since=1h limit=20000\n* | uniq by (app)");
    expect(above.messages).toEqual([CUT]);
  });

  test.each([
    ["* | fields app", " Keep _time among the fields to read every line page by page."],
    ["* | unpack_json", " Write keep_original_fields behind | unpack_json to read every line page by page."],
    ["* | uniq by (a)", ""],
  ])("of %s says what reads every line", async (query, more) => {
    expect((await run(many(10_001), `# since=1h\n${query}`)).messages).toEqual([`${CUT}${more}`]);
  });

  test("at 250,000 cells and at 1,000 columns", async () => {
    const wide = (at: number): Row =>
      Object.fromEntries(Array.from({ length: 500 }, (_, field) => [`f${field}`, String(at)]));
    expect((await run(many(500, wide))).messages).toEqual([]);
    const cells = await run(many(501, wide));
    expect([cells.cells.length, cells.messages[0]]).toEqual([
      500,
      expect.stringContaining("The first 500 rows are shown"),
    ]);
    const columns = await run(many(1_001, (at) => ({ [`f${at}`]: "x" })));
    expect([columns.cells.length, columns.columns.length]).toEqual([250_000 / 500, 500]);
  });

  test("within the first row is none that could be shown", async () => {
    const row = Object.fromEntries(Array.from({ length: 1_001 }, (_, at) => [`f${at}`, "x"]));
    await expect(run([row])).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "A row has more than 1,000 fields. Keep the ones to read, for example with | fields level, app.",
    });
    delete (row as Record<string, string>).f1000;
    expect((await run([row])).columns).toHaveLength(1_000);
  });
});

test("the last hour is said, and an answer of a part of the storage", async () => {
  const { messages } = await run([{ n: "1" }], "options(allow_partial_response=1) * | count() n", true);
  expect(messages).toEqual([
    "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
    "Part of the server's storage did not answer, so rows may be missing here. The query's own options allow such an answer.",
  ]);
});
