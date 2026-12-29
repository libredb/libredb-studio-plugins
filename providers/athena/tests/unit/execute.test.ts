/**
 * One statement against a fake Athena over a real socket: what is refused before anything is sent, what the start
 * holds, that it is started once whatever becomes of its answer, and what each of its ends means.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { pollPause } from "../../src/statement";
import { SECRET_ACCESS_KEY } from "../helpers/credentials";
import { firstAnswers, type Script, workgroupWith } from "../helpers/fake-athena";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import {
  NUMBERS,
  numbers,
  refusal,
  SETTINGS,
  type Statements,
  statements,
  type StatementsOptions,
} from "../helpers/statements";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function on(options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements(options);
  cleanups.push(() => made.close());
  return made;
}
const ending = (script: Script) => ({ script: () => script });
const ROWS: Script = { columns: NUMBERS, rows: numbers(3), scanned: 13_002_342 };

describe("before anything is sent", () => {
  test.each([
    ["an empty text", " \n", "refused-before-send", "The statement is empty. Nothing was sent."],
    [
      "a text over 262,144 bytes",
      `SELECT '${"é".repeat(131_072)}'`,
      "refused-before-send",
      "The statement is longer than 262,144 bytes, the most Athena takes. Nothing was sent.",
    ],
  ])("%s is refused", async (_what, statement, kind, message) => {
    const { server, start } = await on();
    expect(await refusal(start(statement))).toMatchObject({ kind, message } as never);
    expect(server.requests).toEqual([]);
  });

  test("a text of exactly that length goes out", async () => {
    const { server, run } = await on(ending(ROWS));
    await run(`SELECT '${"x".repeat(262_144 - 9)}'`);
    expect(server.count("StartQueryExecution")).toBe(1);
  });

  test("a page that does not begin at the first row is refused", async () => {
    const { server, start } = await on();
    expect((await refusal(start("SELECT 1", { page: { limit: 501, offset: 500 } }))).kind).toBe("offset-unsupported");
    expect(server.requests).toEqual([]);
  });

  test("a write on a read-only connection starts nothing, and a read does", async () => {
    const { server, start, run } = await on({ ...ending(ROWS), readOnly: true });
    for (const write of [
      "DROP TABLE t",
      "INSERT INTO t SELECT 1",
      "SELECT * FROM TABLE(c.system.query(query => ''))",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one statement at a time, so a failure names it.
      const refused = await refusal(start(write));
      expect(refused.kind).toBe("refused-before-send");
      expect(refused.message).toEndWith("Nothing was sent.");
    }
    expect(server.requests).toEqual([]);
    await run("SELECT 1");
    expect(server.count("StartQueryExecution")).toBe(1);
  });
});

describe("the start", () => {
  test("holds the text without its last semicolon, a token, the context and the workgroup", async () => {
    const { server, run } = await on({
      ...ending(ROWS),
      connection: { database: "shop", outputLocation: "s3://typed/", workgroup: "team" },
    });
    await run("SELECT n FROM t;");
    expect(server.requests[0]).toMatchObject({ operation: "StartQueryExecution" });
    expect(server.requests[0]?.body).toEqual({
      QueryString: "SELECT n FROM t",
      ClientRequestToken: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown as string,
      QueryExecutionContext: { Catalog: "AwsDataCatalog", Database: "shop" },
      WorkGroup: "team",
      ResultConfiguration: { OutputLocation: "s3://typed/" },
    });
    await run("SELECT n FROM t");
    const token = ({ body }: { readonly body: Readonly<Record<string, unknown>> }) => body.ClientRequestToken;
    const starts = server.requests.filter(({ operation }) => operation === "StartQueryExecution");
    expect(new Set(starts.map(token)).size).toBe(2);
  });

  test.each([
    ["nothing is typed", {}, SETTINGS, false],
    ["the workgroup enforces its own", { outputLocation: "s3://typed/" }, { ...SETTINGS, enforced: true }, false],
    ["the workgroup manages results", { outputLocation: "s3://typed/" }, { ...SETTINGS, managed: true }, false],
    ["the workgroup is unread", { outputLocation: "s3://typed/" }, undefined, true],
  ] as const)("names a result location only where it counts: %s", async (_what, connection, settings, sent) => {
    const { server, run } = await on({ ...ending(ROWS), connection, settings });
    await run("SELECT 1");
    expect("ResultConfiguration" in (server.requests[0]?.body ?? {})).toBe(sent);
  });

  const broken: Handler = errorAnswer("InternalServerException", "", 500);
  test.each<[string, Handler | "drop"]>([
    ["is lost with its connection", "drop"],
    ["is a fault of the server", broken],
  ])("whose answer %s goes out once more under the same token, and one statement runs", async (_what, turn) => {
    const { server, run } = await on(ending(ROWS));
    firstAnswers(server, "StartQueryExecution", turn);
    expect((await run("SELECT 1")).rows).toHaveLength(3);
    const [first, second] = server.requests;
    expect(second?.body).toEqual(first?.body as never);
    expect([server.count("StartQueryExecution"), server.executions.size]).toEqual([2, 1]);
  });

  test("that nobody answers twice is not sent a third time, and may be running", async () => {
    const { server, start } = await on(ending(ROWS));
    firstAnswers(server, "StartQueryExecution", "drop", "drop");
    const said =
      "The server did not answer the start of the statement, so it may be running and billed. Look at the workgroup's recent queries in Athena before you send it again.";
    expect(await refusal(start("SELECT 1"))).toMatchObject({ kind: "connection", message: said });
    expect([server.count("StartQueryExecution"), server.executions.size]).toEqual([2, 1]);
    // The first may run although the second was refused.
    firstAnswers(server, "StartQueryExecution", "drop", errorAnswer("AccessDeniedException", "no"));
    expect((await refusal(start("SELECT 2"))).message).toBe(said);
  });

  test("that the server refused is not sent again, and throttled it is", async () => {
    const { server, start, run } = await on(ending(ROWS));
    firstAnswers(server, "StartQueryExecution", errorAnswer("InvalidRequestException", "line 1:1: no"));
    expect((await refusal(start("SELECT 1"))).message).toBe("line 1:1: no");
    expect(server.count("StartQueryExecution")).toBe(1);
    firstAnswers(server, "StartQueryExecution", errorAnswer("ThrottlingException", "Rate exceeded"));
    await run("SELECT 1");
    expect([server.count("StartQueryExecution"), server.executions.size]).toEqual([3, 1]);
  });

  test("where no server is reached says so, and not that a statement may run", async () => {
    const { server, start } = await on();
    await server.close();
    const refused = await refusal(start("SELECT 1"));
    expect(refused.kind).toBe("connection");
    expect(refused.message).not.toContain("may be running");
  });

  test("an id of another form is not used", async () => {
    const { server, start } = await on();
    server.answers.StartQueryExecution = { body: { QueryExecutionId: "../x" } };
    expect((await refusal(start("SELECT 1"))).message).toContain("may be running and billed");
    expect(server.asked()).toEqual(["StartQueryExecution"]);
  });
});

describe("the end", () => {
  test("a statement that succeeds answers its rows and what it scanned", async () => {
    const { server, run, start } = await on(ending({ ...ROWS, polls: 2 }));
    const told = await run("SELECT n FROM t");
    expect(told).toEqual({
      columns: [{ name: "n", type: "integer" }],
      rowCount: undefined,
      rows: [[0], [1], [2]],
      warnings: [{ message: "Scanned 12.4 MB in Amazon S3.", severity: "info" }],
    });
    expect(server.asked()).toEqual([
      "StartQueryExecution",
      "GetQueryExecution",
      "GetQueryExecution",
      "GetQueryExecution",
      "GetQueryResults",
    ]);
    const answer = await start("SELECT 1");
    expect(answer.pageApplied).toBe(true);
  });

  test("a statement that is no query says nothing of a scan", async () => {
    const { run } = await on(ending({ type: "DDL" }));
    expect(await run("CREATE DATABASE d")).toEqual({ columns: [], rowCount: 0, rows: [], warnings: [] });
  });

  test("a query that read nothing says that", async () => {
    const { run } = await on(ending({ columns: NUMBERS, rows: [] }));
    expect((await run("SELECT 1")).warnings[0]?.message).toBe("Scanned 0 bytes in Amazon S3.");
  });

  test("a statement that is no query says what it scanned where it scanned something", async () => {
    const scanning = await on({ script: () => ({ type: "UTILITY", columns: NUMBERS, rows: [], scanned: 50_000_000 }) });
    expect((await scanning.run("EXPLAIN ANALYZE SELECT 1")).warnings).toEqual([
      { message: "Scanned 47.68 MB in Amazon S3.", severity: "info" },
    ]);
    const listing = await on({ script: () => ({ type: "UTILITY", columns: NUMBERS, rows: [] }) });
    expect((await listing.run("SHOW TABLES")).warnings).toEqual([]);
  });

  test.each<[string, Script, object]>([
    [
      "in Athena's words, with the place Trino names",
      { error: { ErrorType: 1006, ErrorMessage: "COLUMN_NOT_FOUND: line 2:3: Column 'x' cannot be resolved" } },
      { kind: "query", message: "COLUMN_NOT_FOUND: line 2:3: Column 'x' cannot be resolved", facts: { position: 12 } },
    ],
    [
      "by its reason where it has no error",
      { reason: "line 1:8: no" },
      { message: "line 1:8: no", facts: { position: 8 } },
    ],
    ["with a place outside the text left out", { reason: "line 9:8: no" }, { message: "line 9:8: no", facts: {} }],
    ["without a word", {}, { kind: "query", message: "The statement failed, and Athena stated no reason." }],
    [
      "for want of a right",
      { error: { ErrorType: 1501, ErrorMessage: "Access denied" } },
      {
        kind: "permission",
        message: "Access denied. Check the key's rights on the data and on the query result location in S3.",
      },
    ],
    ["for its time", { error: { ErrorType: 210, ErrorMessage: "Query timeout" } }, { kind: "timeout" }],
    [
      "for the place of its result",
      { error: { ErrorType: 1306, ErrorMessage: "No such bucket" } },
      { kind: "query", message: "No such bucket. Check the query result location." },
    ],
  ])("a statement fails %s", async (_what, script, expected) => {
    const { start } = await on(ending({ end: "FAILED", scanned: 5, ...script }));
    expect(await refusal(start("SELECT 1\n, x"))).toMatchObject(expected);
  });

  test("a failure's words hold no credential", async () => {
    const { start } = await on(ending({ end: "FAILED", reason: `no ${SECRET_ACCESS_KEY}` }));
    expect((await refusal(start("SELECT 1"))).message).toContain("withheld");
  });

  test.each<[string, Script]>([
    ["cancelled", { end: "CANCELLED", reason: "Query exceeded the limit of bytes scanned", scanned: 2_048 }],
    [
      "failed as one a user ended",
      {
        end: "FAILED",
        scanned: 2_048,
        error: { ErrorType: 1014, ErrorMessage: "Query exceeded the limit of bytes scanned" },
      },
    ],
  ])("one that Athena or somebody else ended, %s, is not said to be cancelled", async (_what, script) => {
    const { start } = await on(ending(script));
    expect(await refusal(start("SELECT 1"))).toMatchObject({
      kind: "query",
      message:
        "Athena stopped the statement: Query exceeded the limit of bytes scanned. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
    });
  });

  test("a state nobody knows stops the statement", async () => {
    const { server, start } = await on(ending({ end: "PAUSED" }));
    server.answers.StopQueryExecution = ({ body }) => {
      server.executions.get(String(body.QueryExecutionId))!.state = "CANCELLED";
      return { body: {} };
    };
    expect(await refusal(start("SELECT 1"))).toMatchObject({
      kind: "query",
      message:
        "Athena answered a state this provider does not know. The statement was stopped. It had scanned 0 B, which is billed unless the workgroup has reserved capacity.",
    });
    expect(server.count("StopQueryExecution")).toBe(1);
  });

  test("an engine that changed under the session is named, and its result is not read", async () => {
    const { server, start } = await on(ending({ ...ROWS, engine: "DuckDB engine version 1" }));
    const refused = await refusal(start("SELECT 1"));
    expect(refused.kind).toBe("config");
    expect(refused.message).toContain("runs on DuckDB engine version 1");
    expect(refused.message).toEndWith("The statement ran, and its result was not read.");
    expect(server.count("GetQueryResults")).toBe(0);
  });
});

describe("while it runs", () => {
  test("a question that is lost does not lose the statement", async () => {
    const { server, run } = await on(ending({ ...ROWS, polls: 1 }));
    firstAnswers(server, "GetQueryExecution", "drop", errorAnswer("InternalServerException", "", 500));
    expect((await run("SELECT 1")).rows).toHaveLength(3);
    expect([server.count("StopQueryExecution"), server.executions.size]).toEqual([0, 1]);
  });

  test("five lost in a row stop it, and the error says what the stop learnt", async () => {
    const { server, start } = await on(ending({ ...ROWS, polls: 99 }));
    const down = errorAnswer("InternalServerException", "down", 500);
    firstAnswers(server, "GetQueryExecution", down, down, down, down, down);
    expect(await refusal(start("SELECT 1"))).toMatchObject({
      kind: "connection",
      message:
        "The connection to Athena was lost while the statement ran. Athena could not answer: down. The statement was stopped. It had scanned 12.4 MB, which is billed unless the workgroup has reserved capacity.",
    });
    expect(server.count("StopQueryExecution")).toBe(1);
  }, 10_000);

  test("a key that may not ask after it stops it, and is told why", async () => {
    const { server, start } = await on(ending({ ...ROWS, polls: 99 }));
    firstAnswers(server, "GetQueryExecution", errorAnswer("AccessDeniedException", "no."));
    const refused = await refusal(start("SELECT 1"));
    expect(refused.kind).toBe("permission");
    expect(refused.message).toStartWith(
      "This key may not read a statement's state. Allow athena:GetQueryExecution. no.",
    );
    expect(server.count("StopQueryExecution")).toBe(1);
  });

  test("it is asked after less and less often", () => {
    expect([0, 1, 2, 3, 4].map((nth) => pollPause(nth, 0))).toEqual([100, 200, 400, 800, 1_000]);
    expect(pollPause(63, 60_000)).toBe(2_000);
  });
});

test("four statements run at once, and a fifth is refused before it is sent", async () => {
  const { server, start, session } = await on(ending({ ...ROWS, polls: 99 }));
  const four = ["a", "b", "c", "d"].map((runId) => refusal(start("SELECT 1", { runId })));
  await Bun.sleep(100);
  expect(await refusal(start("SELECT 5", { runId: "e" }))).toMatchObject({
    kind: "pool-exhausted",
    message: "Four statements run on this connection already. Wait for one to end or cancel it. Nothing was sent.",
  });
  expect(await refusal(start("SELECT 5", { runId: "a" }))).toMatchObject({ kind: "refused-before-send" });
  expect(server.executions.size).toBe(4);
  await session.runs.close();
  expect((await Promise.all(four)).map(({ kind }) => kind)).toEqual(Array(4).fill("cancelled") as never);
});

test("a workgroup that changed under the session is read again after the statement it failed", async () => {
  const { server, start, run, session } = await on({
    ...ending(ROWS),
    connection: { outputLocation: "s3://typed/" },
    workgroup: workgroupWith({ EnforceWorkGroupConfiguration: true }),
  });
  firstAnswers(
    server,
    "StartQueryExecution",
    errorAnswer("InvalidRequestException", "Unable to verify/create output location"),
  );
  await refusal(start("SELECT 1"));
  await run("SELECT 1");
  await run("SELECT 1");
  expect(server.count("GetWorkGroup")).toBe(1);
  expect(session.workgroup.settings?.enforced).toBe(true);
  expect(server.requests.at(-1)?.operation).toBe("GetQueryResults");
  const starts = server.requests.filter(({ operation }) => operation === "StartQueryExecution");
  expect(starts.map(({ body }) => "ResultConfiguration" in body)).toEqual([true, false, false]);
});

test("a run whose workgroup cannot be read again gives its place back, and the connection still closes", async () => {
  const { server, session, start, run } = await on(ending({ columns: NUMBERS, rows: [] }));
  session.workgroup.stale = true;
  const answered = server.answers.GetWorkGroup!;
  server.answers.GetWorkGroup = errorAnswer("InvalidRequestException", "gone");
  for (let nth = 0; nth < 5; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one run after the other, each on the place the one before it left.
    expect((await refusal(start("SELECT 1", { runId: `r${nth}` }))).message).toContain("gone");
  }
  server.answers.GetWorkGroup = answered;
  expect((await run("SELECT 1")).rows).toEqual([]);
  await session.runs.close();
});
