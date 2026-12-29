/** A run of the editor's text: what is sent for it, what is read of it, and what each end of a statement says. */
import { afterEach, describe, expect, test } from "bun:test";
import type { Script } from "../helpers/fake-databricks";
import { TOKEN, WAREHOUSE_ID } from "../helpers/credentials";
import { NUMBERS, numbers, refusal, type Statements, statements, type StatementsOptions } from "../helpers/statements";

const open: Statements[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const each of open.splice(0)) await each.close();
});
async function on(script: Script | ((sql: string) => Script), options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements({ script: typeof script === "function" ? script : () => script, ...options });
  open.push(made);
  return made;
}
const THREE: Script = { columns: NUMBERS, chunks: [numbers(3)] };

describe("the start", () => {
  test("names the warehouse, the page's rows and nothing of a session", async () => {
    const made = await on(THREE, { fields: { database: "main", schema: "sales" } });
    await made.run("SELECT 1;");
    expect(JSON.parse(made.server.requests[0]!.body)).toEqual({
      statement: "SELECT 1",
      warehouse_id: WAREHOUSE_ID,
      catalog: "main",
      schema: "sales",
      disposition: "INLINE",
      format: "JSON_ARRAY",
      wait_timeout: "0s",
      on_wait_timeout: "CONTINUE",
      row_limit: 501,
    });
    await made.run("SELECT 1", { page: { unlimited: true } });
    expect(JSON.parse(made.server.requests.at(-2)!.body)).not.toHaveProperty("row_limit");
  });

  test("is not sent for a text that cannot run", async () => {
    const made = await on(THREE, { readOnly: true });
    for (const [text, words] of [
      [" \n", "The statement is empty."],
      ["x".repeat(4 * 1_048_576 + 1), "longer than 4 MiB"],
      ["BEGIN SELECT 1", "A BEGIN ... END block cannot be run"],
      ["DROP TABLE t", "is not one this package can tell is a read"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const error = await refusal(made.run(text));
      expect(error.kind).toBe("refused-before-send");
      expect(error.message).toContain(words);
      expect(error.message).toEndWith("Nothing was sent.");
    }
    expect((await refusal(made.run("SELECT 1", { page: { limit: 10, offset: 10 } }))).kind).toBe("offset-unsupported");
    expect(made.server.sockets.dialled).toBe(0);
  });

  test("a fifth statement waits for none, and is not sent", async () => {
    const made = await on({ ms: 60_000 });
    const four = ["a", "b", "c", "d"].map((runId) => refusal(made.run("SELECT 1", { runId })));
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
    while (made.server.statements.size < 4) await Bun.sleep(5);
    const error = await refusal(made.run("SELECT 1"));
    expect(error.kind).toBe("pool-exhausted");
    expect(made.server.statements.size).toBe(4);
    expect((await refusal(made.start("SELECT 1", { runId: "a" }))).kind).toBe("refused-before-send");
    await made.session.runs.close();
    await Promise.all(four);
  });

  test.each([
    ["lost", 0],
    ["lost-after", 1],
  ] as const)("whose connection is %s is not sent again", async (how, runs) => {
    const made = await on({ ms: 60_000 }, { interrupt: ({ operation }) => (operation === "start" ? how : undefined) });
    const error = await refusal(made.run("INSERT INTO t VALUES (1)"));
    expect(error).toMatchObject({
      kind: "connection",
      message:
        "Databricks has not answered the start, so the statement may be running and billed. Look at Query History in Databricks.",
    });
    expect(made.server.asked()).toEqual(["start"]);
    expect(made.server.statements.size).toBe(runs);
  });

  test("that is answered with a fault of the server is not sent again, and one with an answer of another form", async () => {
    for (const answer of [
      { status: 503, body: { error_code: "TEMPORARILY_UNAVAILABLE", message: "later" } },
      { body: {} },
      { body: { statement_id: "a/b" } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on({}, { interrupt: ({ operation }) => (operation === "start" ? answer : undefined) });
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const error = await refusal(made.run("SELECT 1"));
      expect(error.kind).toBe("connection");
      expect(error.message).toContain("Look at Query History in Databricks");
      expect(made.server.asked()).toEqual(["start"]);
    }
  });
});

describe("the rows", () => {
  test("come chunk by chunk, no more than the page holds", async () => {
    const chunks = [numbers(2), numbers(2, 3), numbers(2, 5)];
    const made = await on({ columns: NUMBERS, chunks });
    const all = await made.run("SELECT 1", { page: { unlimited: true } });
    expect(all.rows).toEqual([[1], [2], [3], [4], [5], [6]]);
    expect(all.rowCount).toBeUndefined();
    expect(
      made.server.requests.filter(({ operation }) => operation === "chunk").map(({ path }) => path.split("/").at(-1)),
    ).toEqual(["1", "2"]);
    expect((await made.run("SELECT 1", { page: { limit: 3, offset: 0 } })).rows).toEqual([[1], [2], [3]]);
    expect(made.server.count("chunk")).toBe(3);
    expect(all.warnings).toEqual([]);
  });

  test("are not asked for before they are read, and an address the server names is not followed", async () => {
    const made = await on({
      columns: NUMBERS,
      chunks: [numbers(1), numbers(1, 2)],
      over: {
        result: {
          data_array: [["1"]],
          next_chunk_index: 1,
          next_chunk_internal_link: "/api/2.0/sql/warehouses/x",
          external_links: [{ external_link: "http://127.0.0.1:1/x" }],
        },
      },
    });
    const { results } = await made.start("SELECT 1");
    expect(made.server.count("chunk")).toBe(0);
    await results[0]!.close();
    expect((await made.run("SELECT 1")).rows).toEqual([[1], [2]]);
    expect(new Set(made.server.asked())).toEqual(new Set(["start", "status", "chunk"]));
  });

  test("keep their digits, null apart from the empty text, and two columns of one name", async () => {
    const columns = [
      { name: "a", type_name: "DECIMAL", type_text: "DECIMAL(38,2)" },
      { name: "a", type_name: "STRING" },
      { name: "b", type_name: "LONG", type_text: "BIGINT" },
    ];
    const made = await on({
      columns,
      chunks: [
        [
          ["1234567890123456789012345678901234567.10", "", "9007199254740993"],
          [null, null, null],
        ],
      ],
    });
    const { rows, columns: named } = await made.run("SELECT 1");
    expect(rows).toEqual([
      ["1234567890123456789012345678901234567.10", "", "9007199254740993"],
      [null, null, null],
    ]);
    expect(named).toEqual([
      { name: "a", type: "DECIMAL(38,2)" },
      { name: "a (2)", type: "STRING" },
      { name: "b", type: "BIGINT" },
    ]);
  });

  test("of a statement without a result are none", async () => {
    const made = await on({ columns: [], chunks: [] });
    expect(await made.run("CREATE TABLE t (a INT)")).toEqual({
      rows: [],
      rowCount: undefined,
      columns: [],
      warnings: [],
    });
  });

  test("of a write say how many it changed, and a query's column of that name says nothing", async () => {
    const columns = ["num_affected_rows", "num_inserted_rows"].map((name) => ({ name, type_name: "LONG" }));
    const made = await on({ columns, chunks: [[["7", "7"]]] });
    expect(await made.run("INSERT INTO t SELECT 1")).toMatchObject({ rows: [[7, 7]], rowCount: 7 });
    expect((await made.run("SELECT 1")).rowCount).toBeUndefined();
  });

  test.each([
    ["a row too short", { result: { data_array: [[]] } }],
    ["a row too long", { result: { data_array: [["1", "2"]] } }],
    ["a cell that is no text", { result: { data_array: [[1]] } }],
    ["rows that are no list", { result: { data_array: {} } }],
    ["columns that are no list", { manifest: { schema: { columns: {} } } }],
    ["a chunk that names itself", { result: { data_array: [["1"]], next_chunk_index: 0 } }],
  ])("of another form fail: %s", async (_, over) => {
    const made = await on({ ...THREE, over });
    expect(await refusal(made.run("SELECT 1"))).toMatchObject({
      kind: "connection",
      message: "The answer does not have the shape of a result.",
    });
    // The run's name is free again.
    await refusal(made.run("SELECT 1", { runId: "a" }));
    await refusal(made.run("SELECT 1", { runId: "a" }));
  });

  test("a result of empty parts without an end is given up", async () => {
    const first = { ...THREE, over: { result: { data_array: [], next_chunk_index: 1 } } };
    const made = await on(first, {
      interrupt: ({ operation, path }) =>
        operation === "chunk"
          ? { body: { data_array: [], next_chunk_index: Number(path.split("/").at(-1)) + 1 } }
          : undefined,
    });
    expect((await refusal(made.run("SELECT 1"))).message).toContain("100 parts of the result in a row without a row");
    expect(made.server.count("chunk")).toBe(99);
  });

  test("that Databricks cut without being asked are said to be cut", async () => {
    const manifest = {
      schema: { columns: [{ name: "n", type_name: "INT", position: 0 }] },
      truncated: true,
      total_row_count: 3,
    };
    const made = await on({ ...THREE, over: { manifest } });
    expect((await made.run("SELECT 1")).warnings).toEqual(["Databricks cut this result short."]);
    expect((await made.run("SELECT 1", { page: { limit: 3, offset: 0 } })).warnings).toEqual([]);
  });

  test("of a statement Databricks closed are read where they are there", async () => {
    const manifest = { schema: { columns: [{ name: "n", type_name: "INT", position: 0 }] } };
    const made = await on({ end: "CLOSED", over: { manifest, result: { data_array: [["1"]] } } });
    expect((await made.run("SELECT 1")).rows).toEqual([[1]]);
    const other = await on({ end: "CLOSED" });
    expect((await refusal(other.run("SELECT 1"))).message).toBe(
      "Databricks no longer holds the result of this statement.",
    );
  });
});

describe("the end", () => {
  test("of a statement that failed is its words, its place and its state", async () => {
    const message =
      "[TABLE_OR_VIEW_NOT_FOUND] The table `x` cannot be found. SQLSTATE: 42P01 (line 1, pos 14)\n\n== SQL ==\nSELECT * FROM x\n--------------^^^\n";
    const made = await on({ end: "FAILED", sqlState: "42P01", error: { error_code: "BAD_REQUEST", message } });
    const error = await refusal(made.run("SELECT * FROM x"));
    expect(error.kind).toBe("query");
    expect(error.message).not.toContain("== SQL");
    expect(error.facts).toMatchObject({ position: 15, sqlState: "42P01", code: "TABLE_OR_VIEW_NOT_FOUND" });
    expect(made.server.count("cancel")).toBe(0);
  });

  test("of a statement that failed shows no credential the server repeats", async () => {
    for (const principal of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on(
        { end: "FAILED", error: { message: `no such user: ${TOKEN} minted-1-of-this-test` } },
        { principal },
      );
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await refusal(made.run("SELECT 1"))).message).toBe(
        "(the server's text was withheld because it contained the configured credential)",
      );
    }
  });

  test("of a statement somebody else stopped does not say that this run was cancelled", async () => {
    const made = await on({ end: "CANCELED", error: { message: "by a limit" } });
    expect(await refusal(made.run("SELECT 1"))).toMatchObject({
      kind: "query",
      message: "Databricks stopped the statement. by a limit.",
    });
  });

  test("of a statement Databricks takes for no read is a refusal of its rights", async () => {
    const message = "[OP_NOT_SUPPORTED_READ_ONLY] Not in this mode. SQLSTATE: 42KD1";
    const made = await on(
      { end: "FAILED", sqlState: "42KD1", error: { message } },
      { readOnly: true, principal: true },
    );
    const error = await refusal(made.run("SELECT 1"));
    expect(error.kind).toBe("permission");
    expect(error.message).toStartWith("Databricks refused it: the token is for reads alone.");
  });

  test("a state nobody knows ends the run and stops the statement", async () => {
    const made = await on(
      { ms: 60_000 },
      {
        interrupt: ({ operation }, nth) =>
          operation === "status" && nth === 1
            ? { body: { statement_id: "x", status: { state: "PAUSED" } } }
            : undefined,
      },
    );
    const error = await refusal(made.run("SELECT 1"));
    expect(error.kind).toBe("query");
    expect(error.message).toBe(
      "Databricks answered a state this package does not know. The statement was stopped. The warehouse goes on until it stops by itself.",
    );
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("a lost question or two end nothing", async () => {
    const made = await on(
      { ...THREE, polls: 1 },
      { interrupt: ({ operation }, nth) => (operation === "status" && nth < 3 ? "lost" : undefined) },
    );
    expect((await made.run("SELECT 1")).rows).toHaveLength(3);
    expect(made.server.count("cancel")).toBe(0);
  });
});

test("a setting says that it is over with its statement", async () => {
  const made = await on({});
  expect((await made.run("USE a.b")).warnings).toEqual([
    "Each statement runs by itself here: this one has no effect on the next. Set Catalog and Schema on the connection, or write names with three parts.",
  ]);
});
