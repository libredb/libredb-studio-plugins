/** A run of the editor's text: what is sent for it, what is read of it, and what each end of a statement says. */
import { afterEach, describe, expect, test } from "bun:test";
import { column, type Interruption, type Script } from "../helpers/fake-dremio";
import {
  counted,
  NUMBERS,
  numbers,
  refusal,
  said,
  type Statements,
  statements,
  type StatementsOptions,
} from "../helpers/statements";

const open: Statements[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});
async function on(script: Script | ((sql: string) => Script), options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements({ script: typeof script === "function" ? script : () => script, ...options });
  open.push(made);
  return made;
}
const THREE: Script = { columns: NUMBERS, rows: numbers(3) };
const ALL = { page: { unlimited: true } } as const;
const bounds = () => ({ signal: new AbortController().signal, deadline: Date.now() + 5_000 });
const offsets = ({ server }: Statements): string[] =>
  server.requests
    .filter(({ operation }) => operation === "results")
    .map(({ query }) => `${query.get("offset")}+${query.get("limit")}`);
const fails = (answer: Interruption, operation: string) => ({
  interrupt: (request: { readonly operation: string }) => (request.operation === operation ? answer : undefined),
});

describe("the start", () => {
  test("holds the text and Context, and nothing else", async () => {
    const made = await on(THREE, { context: 'Samples."samples.dremio.com"' });
    await made.run("SELECT 1 ; -- end");
    expect(JSON.parse(made.server.requests[0]!.body)).toEqual({
      sql: "SELECT 1   -- end",
      context: ["Samples", "samples.dremio.com"],
    });
    const without = await on(THREE);
    await without.run("SELECT 1");
    expect(without.server.requests[0]!.body).toBe('{"sql":"SELECT 1"}');
  });

  test.each([
    ["", "The statement is empty."],
    [" \n-- a comment\n;", "The statement is empty."],
    ["x".repeat(1_048_577), "longer than 1 MiB"],
    ["é".repeat(524_289), "longer than 1 MiB"],
    ["SELECT 1; SELECT 2", "more than one statement"],
    ["SELECT '\0'", "holds a NUL or half of a character"],
    ["SELECT '\ud800'", "holds a NUL or half of a character"],
    ["DROP TABLE t", "is not one this package can tell is a read"],
  ])("is not sent for a text that cannot run: %#", async (text, words) => {
    const made = await on(THREE, { readOnly: true });
    const { kind, message } = await refusal(made.run(text));
    expect(kind).toBe("refused-before-send");
    expect(message).toContain(words);
    expect(message).toEndWith("Nothing was sent.");
    expect(made.server.sockets.dialled).toBe(0);
  });

  test("is not sent for a page that begins behind the first row", async () => {
    const made = await on(THREE);
    expect((await refusal(made.run("SELECT 1", { page: { limit: 10, offset: 10 } }))).kind).toBe("offset-unsupported");
    expect(made.server.sockets.dialled).toBe(0);
  });

  test("a fifth statement waits for none, and a name in use is refused", async () => {
    const made = await on({ ms: 60_000 });
    const four = ["a", "b", "c", "d"].map((runId) => refusal(made.run("SELECT 1", { runId })));
    // oxlint-disable-next-line no-await-in-loop -- until the four are out.
    while (made.server.jobs.size < 4) await Bun.sleep(5);
    expect((await refusal(made.run("SELECT 1"))).kind).toBe("pool-exhausted");
    expect((await refusal(made.start("SELECT 1", { runId: "a" }))).kind).toBe("refused-before-send");
    expect(made.server.jobs.size).toBe(4);
    await made.session.runs.close();
    await Promise.all(four);
  });

  test.each([
    ["lost", 0],
    ["lost-after", 1],
  ] as const)("whose connection is %s is not sent again", async (how, jobs) => {
    const made = await on({ ms: 60_000 }, fails(how, "start"));
    expect(await refusal(made.run("INSERT INTO t VALUES (1)"))).toMatchObject({
      kind: "connection",
      message:
        "Dremio has not answered the start, so the statement may be running or done. Look at Jobs in Dremio before you run it again.",
    });
    expect(made.server.asked()).toEqual(["start"]);
    expect(made.server.jobs.size).toBe(jobs);
  });

  test.each([{ status: 503, body: "" }, { body: {} }, { body: { id: "a/b" } }, { body: "<html>" }])(
    "that is answered in another form is not sent again: %#",
    async (answer) => {
      const made = await on({}, fails(answer, "start"));
      const { kind, message } = await refusal(made.run("SELECT 1"));
      expect(kind).toBe("connection");
      expect(message).toContain("Look at Jobs in Dremio before you run it again.");
      expect(made.server.asked()).toEqual(["start"]);
    },
  );

  test.each([
    { status: 201, body: { id: "14cc-1" } },
    { status: 202, body: {} },
    { status: 400, body: "<html>" },
    { status: 403, body: "<html>" },
    { status: 403, body: "" },
    { status: 404, body: "<html>" },
    { status: 408, body: "" },
  ])("that is answered as Dremio does not says that the statement may have been started: %j", async (answer) => {
    const made = await on({}, fails(answer, "start"));
    const { kind, message } = await refusal(made.run("INSERT INTO t VALUES (1)"));
    expect(kind).toBe("connection");
    expect(message).toContain("The statement may have been started.");
    expect(message).toContain("Look at Jobs in Dremio before you run it again.");
    expect(made.server.asked()).toEqual(["start"]);
  });

  test("that Dremio had no room for says that nothing was run", async () => {
    const made = await on({}, fails({ status: 429, body: "" }, "start"));
    const { message } = await refusal(made.run("INSERT INTO t VALUES (1)"));
    expect(message).toBe("Dremio takes no more requests at the moment. Nothing was run.");
    expect(made.server.asked()).toEqual(["start"]);
  });
});

describe("the end", () => {
  test("of a failed job is told in the server's words, with its place", async () => {
    const made = await on({
      end: "FAILED",
      error: 'Encountered "FORM" at line 2, column 3.\nWas expecting one of:\n    "FROM" ...\n',
    });
    const { kind, message, facts } = await refusal(made.run("SELECT 1\r\n  FORM t;"));
    expect([kind, message, facts.position]).toEqual(["query", 'Encountered "FORM" at line 2, column 3.', 13]);
  });

  test("of a job somebody else stopped holds Dremio's reason, and behind a write that it can have changed something", async () => {
    const made = await on({ end: "CANCELED", cancellationReason: "Query was cancelled by the queue" });
    const read = await refusal(made.run("SELECT 1"));
    expect([read.kind, read.message]).toEqual([
      "query",
      "Dremio stopped the statement. Query was cancelled by the queue.",
    ]);
    expect((await refusal(made.run("UPDATE t SET a = 1"))).message).toBe(
      "Dremio stopped the statement. Query was cancelled by the queue. A change can have been made all the same. Look at the table before you run it again.",
    );
  });

  test.each(["INVALID_STATE", "SOMETHING_NEW"])("in the state %s stops the job", async (state) => {
    const made = await on({ ms: 60_000, state });
    const { message } = await refusal(made.run("SELECT 1"));
    expect(message).toBe("Dremio answered a state this package does not know. Dremio stopped the statement.");
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("is waited for through every state on the way", async () => {
    const made = await on({ ms: 250, state: "ENGINE_START", ...THREE });
    expect((await made.run("SELECT 1")).rows).toHaveLength(3);
    expect(made.server.count("job")).toBeGreaterThan(1);
    expect(made.server.count("cancel")).toBe(0);
  });
});

describe("the rows of a query", () => {
  test.each([
    [50, ["0+50"], 50],
    [500, ["0+500"], 500],
    [501, ["0+500", "500+1"], 501],
    [2_000, ["0+500", "500+500", "1000+500"], 1_200],
  ])("a page of %d asks for no row more", async (limit, parts, rows) => {
    const made = await on({ columns: NUMBERS, rows: numbers(1_200) });
    const answer = await made.run("SELECT 1", { page: { limit, offset: 0 } });
    expect(answer.rows).toHaveLength(rows);
    expect(answer.rows.at(-1)).toEqual([rows]);
    expect(answer.rowCount).toBe(1_200);
    expect(offsets(made)).toEqual(parts);
  });

  test("come part by part, and end with Dremio's count", async () => {
    const made = await on({ columns: NUMBERS, rows: numbers(1_000) });
    const { results } = await made.start("SELECT 1", ALL);
    expect(offsets(made)).toEqual(["0+500"]);
    await results[0]!.close();
    expect((await made.run("SELECT 1", ALL)).rows).toHaveLength(1_000);
    expect(offsets(made)).toEqual(["0+500", "0+500", "500+500"]);
  });

  test("fewer than Dremio counted are no whole result", async () => {
    const made = await on({ columns: NUMBERS, rows: numbers(3), rowCount: 4 });
    const { message } = await refusal(made.run("SELECT 1", ALL));
    expect(message).toBe("Fewer rows arrived than Dremio counted. The result is not whole.");
  });

  test("of a count of none need no second part", async () => {
    const made = await on({ columns: NUMBERS, rows: [] });
    expect(await made.run("SELECT 1", ALL)).toEqual({
      rows: [],
      rowCount: 0,
      columns: [{ name: "n", type: "INTEGER" }],
      warnings: [],
    });
    expect(made.server.count("results")).toBe(1);
  });

  test("a part that is too large is asked for again with fewer rows, and one row that is too large fails", async () => {
    const wide = { v: "x".repeat(300_000) };
    const made = await on({ columns: [column("v", "VARCHAR")], rows: Array.from({ length: 120 }, () => wide) });
    expect((await made.run("SELECT 1", ALL)).rows).toHaveLength(120);
    expect(offsets(made)).toEqual(["0+500", "0+100", "100+100"]);

    const one = await on({ columns: [column("v", "VARCHAR")], rows: [`{"v":"${"x".repeat(33 * 1_048_576)}"}`] });
    const { kind, message } = await refusal(one.run("SELECT 1"));
    expect([kind, message]).toEqual([
      "byte-budget-refusal",
      "One row is larger than 32 MiB, the most this package reads. Select fewer columns.",
    ]);
    expect(offsets(one)).toEqual(["0+501", "0+100", "0+20", "0+4", "0+1"].with(0, "0+500"));
  }, 20_000);
});

describe("an answer that is no result", () => {
  const SCHEMA = '[{"name":"n","type":{"name":"INTEGER"}}]';
  test.each([
    "",
    "<html>",
    "[]",
    "{}",
    `{"rowCount":1,"schema":${SCHEMA}}`,
    `{"rowCount":-1,"schema":${SCHEMA},"rows":[]}`,
    `{"rowCount":"1","schema":${SCHEMA},"rows":[{"n":1}]}`,
    `{"rowCount":1,"schema":{},"rows":[{"n":1}]}`,
    `{"rowCount":1,"schema":[{"name":""}],"rows":[{"":1}]}`,
    `{"rowCount":1,"schema":[{"name":"n"},{"name":"n"}],"rows":[{"n":1,"n":2}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1,"m":2}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1,"n":2}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[[1]]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":nope}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1}{"n":2}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1},]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1},{"n":2}]}`,
    `{"rowCount":1,"schema":${SCHEMA},"rows":[{"n":1}]} x`,
  ])("fails with one sentence: %s", async (body) => {
    const made = await on({}, fails({ body }, "results"));
    const { kind, message } = await refusal(made.run("SELECT 1", ALL));
    expect([kind, message]).toEqual(["connection", "The answer does not have the shape of a result."]);
  });

  test("holds more rows than were asked for", async () => {
    const rows = JSON.stringify(numbers(51));
    const made = await on({}, fails({ body: `{"rowCount":51,"schema":${SCHEMA},"rows":${rows}}` }, "results"));
    expect((await refusal(made.run("SELECT 1", { page: { limit: 50, offset: 0 } }))).message).toContain("the shape");
  });

  test("changes its columns between two parts", async () => {
    const other = `{"rowCount":600,"schema":[{"name":"m","type":{"name":"INTEGER"}}],"rows":[]}`;
    const made = await on(
      { columns: NUMBERS, rows: numbers(600) },
      { interrupt: ({ operation }, nth) => (operation === "results" && nth === 2 ? { body: other } : undefined) },
    );
    expect((await refusal(made.run("SELECT 1", ALL))).message).toContain("the shape");
  });

  test("behind a write says that the write was made", async () => {
    for (const answer of [{ body: "<html>" }, { status: 404, body: { errorMessage: "gone" } }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on({}, fails(answer, "results"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(made.run("DELETE FROM t"))).message).toStartWith(
        "Dremio completed the statement, so what it wrote stays. Its answer could not be read: ",
      );
    }
  });
});

describe("the bounds of a result", () => {
  test("columns", async () => {
    const columns = Array.from({ length: 6_401 }, (_, at) => column(`c${at}`, "INTEGER"));
    const { kind, message } = await refusal((await on({ columns })).run("SELECT 1"));
    expect(kind).toBe("byte-budget-refusal");
    expect(message).toContain("more than 6,400 columns");
  });

  test("values, counted before a row of them is made", async () => {
    const columns = Array.from({ length: 6_000 }, (_, at) => column(`c${at}`, "INTEGER"));
    const row = JSON.stringify(Object.fromEntries(columns.map(({ name }) => [name, 1])));
    const made = await on({ columns, rows: Array.from({ length: 1_000 }, () => row) });
    const { kind, message } = await refusal(made.run("SELECT 1", ALL));
    expect(kind).toBe("byte-budget-refusal");
    expect(message).toContain("more than 5,000,000 values");
  }, 20_000);
});

describe("a statement that is no query", () => {
  test.each([
    ["INSERT INTO t VALUES (1)", counted("Rows Inserted", 7), 7],
    ["UPDATE t SET a = 1", { ...counted("Rows Updated", 2), rowCount: 3 }, 2],
    ["DELETE FROM t", counted("Rows Deleted", 0), 0],
    ["MERGE INTO t", counted("Rows Merged", 4), 4],
    ["ALTER TABLE t", counted("Rows Counted", 4), undefined],
    [
      "CREATE TABLE t AS SELECT 1",
      {
        columns: [column("Fragment", "VARCHAR"), column("Records", "BIGINT")],
        rows: [
          { Fragment: "0_0", Records: 5 },
          { Fragment: "0_1", Records: 6 },
          { Fragment: "1_0", Records: 7 },
        ],
      },
      18,
    ],
    ["CREATE TABLE t (a INT)", said(true), undefined],
  ])("answers how many rows it changed: %s", async (statement, script, changed) => {
    const made = await on(script);
    const answer = await made.run(statement);
    expect(answer.rowCount).toBe(changed as number);
    expect(answer.rows).toHaveLength(script.rows.length);
    expect(answer.warnings).toEqual([]);
  });

  test("that Dremio says was not done warns", async () => {
    const made = await on(said(false));
    expect((await made.run("DROP TABLE IF EXISTS t")).warnings).toEqual(["Dremio answered that this was not done."]);
  });

  test("reads rows its count does not hold, to the part without one", async () => {
    const made = await on({ columns: NUMBERS, rows: numbers(651), rowCount: 0 });
    const answer = await made.run("SHOW TABLES IN lake", ALL);
    expect(answer.rows).toHaveLength(651);
    expect(answer.rowCount).toBeUndefined();
    expect(offsets(made)).toEqual(["0+500", "500+500", "651+500"]);
    expect((await made.run("SHOW TABLES IN lake", { page: { limit: 50, offset: 0 } })).rows).toHaveLength(50);
  });

  test.each(["USE lake", "set a = 1", "RESET a", "ALTER SESSION SET a = 1"])(
    "that is for a session says that it has no effect: %s",
    async (statement) => {
      const [warning] = (await (await on(said(true))).run(statement)).warnings;
      expect(warning).toStartWith("Each statement runs by itself here");
    },
  );
});

test("a connection that is lost at a poll is asked again, and one login is made again once", async () => {
  const made = await on(THREE, {
    token: false,
    interrupt: ({ operation }, nth) => (operation === "job" && nth < 3 ? "lost" : undefined),
  });
  expect((await made.run("SELECT 1")).rows).toHaveLength(3);
  made.server.logins.clear();
  expect((await made.run("SELECT 1")).rows).toHaveLength(3);
  expect(made.server.count("login")).toBe(2);
  expect(made.server.jobs.size).toBe(2);
  expect((await made.session.client.send({ operation: "top" }, bounds())).body).toEqual({ data: [] });
});
