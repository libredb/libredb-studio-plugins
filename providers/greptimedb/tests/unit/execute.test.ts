/**
 * One run over an HTTP server a test scripts: what is sent for it, what it answers, and what its end is told as by how
 * far it had come. The client is the package's own, so a stop closes a real connection.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { ServerResponse } from "node:http";
import type { CallContext, ExecuteRequest, PageBound } from "@libredb/provider-sdk/calls";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { GreptimedbError } from "../../src/errors";
import { type RunSession, runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";
import { SIGN_IN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import {
  affected,
  errorAnswer,
  fakeServer,
  type FakeServer,
  type Handler,
  records,
  table,
} from "../helpers/fake-server";
import { readAll } from "../helpers/served";

const ALL: PageBound = { unlimited: true };
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const GOES_ON = "The connection to the server was closed, and the server may go on computing it for some time.";
const READ_CLOSED = `The statement was cancelled. ${GOES_ON}`;
const READ_LATE = `The statement took longer than its time. ${GOES_ON}`;
const WRITE_CLOSED =
  "The connection to the server was closed. An INSERT or DELETE ends there and keeps the rows it changed by then; a CREATE, ALTER or DROP is carried out. Look at the data before you run it again.";

let server: FakeServer;
let client: Client | undefined;
afterEach(async () => {
  client?.close();
  await server.close();
});

async function sessionOver(answer: Handler, given: Partial<RunSession> = {}): Promise<RunSession> {
  server = await fakeServer({ "*": answer, "SELECT 1": answer });
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: server.port, ...SIGN_IN } as never });
  client = createClient(options, loopbackEgress());
  const { secretForms } = options;
  return { client, runs: createRuns(), readOnly: false, secretForms, statementTimeoutMs: undefined, ...given };
}

const context = (ms = 20_000, signal = new AbortController().signal): CallContext =>
  ({ deadline: Date.now() + ms, signal }) as unknown as CallContext;

const run = (session: RunSession, statement: string, given: Partial<ExecuteRequest> = {}, ctx = context()) =>
  runStatement(session, { statement, page: ALL, ...given } as ExecuteRequest, ctx);

const failureOf = (running: Promise<unknown>): Promise<GreptimedbError> =>
  running.then(
    () => Promise.reject(new Error("expected a failure")),
    (error: unknown) => error as GreptimedbError,
  );

/** Waits until `met` holds. */
async function until(met: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- looked at again only a moment later.
  while (!met()) await new Promise((later) => setTimeout(later, 2));
}

const ROWS = table(["n Int64"], [[1], [2], [3]]);

test("the text is sent once and as it was typed, and its rows are answered", async () => {
  const session = await sessionOver(ROWS);
  const text = " SELECT n + 1 & '%é'\r\n ; ";
  const answer = await run(session, text);
  expect(answer).toMatchObject({ warnings: [], pageApplied: false });
  expect(answer.results[0]?.rowCount).toBe(3);
  expect((await readAll(answer)).rows).toEqual([[1], [2], [3]]);
  expect(server.requests.map(({ sql, params }) => [sql, params])).toEqual([
    [text, { db: "public", format: "greptimedb_v1" }],
  ]);
});

test("a plan is asked for, and a server that has none says so", async () => {
  const session = await sessionOver(({ sql }) =>
    sql === "EXPLAIN SHOW TABLES" ? errorAnswer(500, 1003, "Internal error: 1003") : ROWS,
  );
  await run(session, "SELECT 1", { plan: true });
  await run(session, "TQL EVAL (0, 1, '1s') up", { plan: true });
  await run(session, "EXPLAIN SELECT 1", { plan: true });
  expect(server.statements()).toEqual(["EXPLAIN SELECT 1", "TQL EXPLAIN (0, 1, '1s') up", "EXPLAIN SELECT 1"]);
  const failure = await failureOf(run(session, "SHOW TABLES", { plan: true }));
  expect([failure.kind, failure.message]).toEqual(["query", "The server has no plan for this statement."]);
});

test("a page is a parameter beside the text, and tells the number of rows only where they are all", async () => {
  const session = await sessionOver(ROWS);
  for (const [limit, rowCount] of [
    [0, undefined],
    [2, undefined],
    [3, undefined],
    [4, 3],
  ] as const) {
    for (const text of ["SHOW TABLES", "TQL EVAL (0, 1, '1s') up"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      const answer = await run(session, text, { page: { limit, offset: 0 } });
      expect(answer.pageApplied).toBe(true);
      expect(answer.results[0]?.rowCount).toBe(rowCount as never);
      expect(server.requests.at(-1)?.params.limit).toBe(String(limit));
    }
  }
});

test.each<[string, Partial<ExecuteRequest>, Partial<RunSession>, string, string]>([
  [
    "SELECT 1",
    { page: { limit: 5, offset: 5 } },
    {},
    "offset-unsupported",
    "A result is read from its first row alone.",
  ],
  ["SELECT 1; SELECT 2", {}, {}, "refused-before-send", "This text holds 2 statements"],
  ["UPDATE t SET a = 1", {}, {}, "refused-before-send", "GreptimeDB has no UPDATE."],
  ["DROP TABLE t", {}, { readOnly: true }, "refused-before-send", "DROP is not a read this package knows"],
  ["DROP TABLE t", { plan: true }, { readOnly: true }, "refused-before-send", "DROP is not a read this package knows"],
  ["SELECT flush_table('t')", {}, { readOnly: true }, "refused-before-send", "This text calls flush_table"],
])("%s is refused and nothing is sent", async (text, request, given, kind, sentence) => {
  const session = await sessionOver(ROWS, given);
  const failure = await failureOf(run(session, text, { ...request, runId: "a" }));
  expect([failure.kind, failure.message.slice(0, sentence.length)]).toEqual([kind as never, sentence]);
  expect(server.requests).toEqual([]);
  // Its name is free again.
  await run(session, "SELECT 1", { runId: "a" });
});

const ONCE = "This holds for its own request alone: the next statement starts with the connection's settings again.";

test.each<[string, Handler, readonly string[], number | undefined]>([
  ["INSERT INTO t VALUES (1)", affected(5), [], 5],
  ["replace into t values (1)", affected(1), [], 1],
  ["/* a */ DELETE FROM t", affected(0), [], 0],
  ["CREATE TABLE t (ts TIMESTAMP TIME INDEX)", affected(0), ["The statement was carried out."], undefined],
  ["ADMIN flush_table('t')", affected(0), ["The statement was carried out."], undefined],
  ["SET time_zone = 'UTC'", affected(0), [ONCE], undefined],
  ["USE shop", table([]), [`${ONCE} Name the database in front of the table instead.`], 0],
])("%s says what it came to", async (text, answer, warnings, rowCount) => {
  const answered = await run(await sessionOver(answer), text, { page: { limit: 10, offset: 0 } });
  expect(answered.warnings.map(({ message }) => message)).toEqual([...warnings]);
  expect(answered.results[0]?.columns).toEqual([]);
  expect(answered.results[0]?.rowCount).toBe(rowCount as never);
  expect((await readAll(answered)).rows).toEqual([]);
});

test("a refusal of the server names the place in the typed text and is no doubt about a write", async () => {
  const session = await sessionOver(({ sql }) => {
    const at = sql.indexOf(",,");
    return errorAnswer(400, 2000, `Expected: an expression, found: , at Line: 1, Column: ${at + 2}`);
  });
  for (const plan of [false, true]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    const failure = await failureOf(run(session, "INSERT INTO t VALUES (1,, 2)", plan ? { plan } : {}));
    expect([failure.kind, failure.position]).toEqual(["query", 25]);
    expect(failure.message).not.toContain("carried out");
  }
});

/** An answer that never comes. */
const SILENT: Handler = () => undefined;
/** The head of a list of rows and most of its rows, and nothing behind them. */
const STALLS: Handler = (_, response: ServerResponse) => {
  const whole = JSON.stringify(
    records(
      ["n Int64"],
      Array.from({ length: 100 }, (_row, at) => [at]),
    ),
  );
  response.writeHead(200, { "content-type": "application/json" });
  response.write(whole.slice(0, whole.indexOf("[99]")));
  return undefined;
};

test("a stop of a known read says that it may be computed on, and a stop of anything else says what may stay", async () => {
  for (const [text, readOnly, kind, message, cancelled] of [
    ["SELECT 1", false, "cancelled", READ_CLOSED, false],
    ["SELECT 1", true, "cancelled", READ_CLOSED, false],
    ["INSERT INTO t SELECT * FROM u", false, "connection", WRITE_CLOSED, false],
    ["DROP TABLE t", false, "connection", WRITE_CLOSED, false],
    ["SELECT newfn(1)", false, "connection", WRITE_CLOSED, false],
    ["SELECT flush_table('t')", false, "connection", WRITE_CLOSED, false],
  ] as const) {
    // oxlint-disable no-await-in-loop -- one server after the other.
    const session = await sessionOver(SILENT, { readOnly });
    const running = failureOf(run(session, text, { runId: "a" }));
    await until(() => server.requests.length === 1);
    const told = session.runs.cancel("a", Date.now() + 5_000);
    expect(await running).toMatchObject({ kind, message });
    expect(await told).toBe(cancelled);
    // Nothing of the run is left: its name, its connection.
    expect(await session.runs.cancel("a", Date.now() + 5_000)).toBe(false);
    await until(() => server.sockets.open === 0);
    client?.close();
    await server.close();
    // oxlint-enable no-await-in-loop
  }
  server = await fakeServer();
});

test("the statement's own time and the call's both end it as a timeout, a second before the call's end", async () => {
  for (const [text, message] of [
    ["SELECT 1", READ_LATE],
    ["DELETE FROM t", WRITE_CLOSED],
  ] as const) {
    for (const [statementTimeoutMs, ms, least, most] of [
      [60, 20_000, 55, 700],
      [undefined, 1_200, 850, 1_190],
    ] as const) {
      // oxlint-disable no-await-in-loop -- one after the other, since each is timed.
      const session = await sessionOver(SILENT, { statementTimeoutMs });
      const begun = performance.now();
      const failure = await failureOf(run(session, text, {}, context(ms)));
      const took = performance.now() - begun;
      expect([failure.kind, failure.message]).toEqual(["timeout", message]);
      expect([text, took >= least && took <= most]).toEqual([text, true]);
      client?.close();
      await server.close();
      // oxlint-enable no-await-in-loop
    }
  }
  server = await fakeServer();
});

test("a call that is over before it begins sends nothing", async () => {
  for (const [ms, kind, message] of [
    [20_000, "cancelled", "The statement was cancelled before it was sent. Nothing was run."],
    [-1, "timeout", "The statement's time ended before it was sent. Nothing was run."],
  ] as const) {
    // oxlint-disable no-await-in-loop -- one server after the other.
    const session = await sessionOver(SILENT);
    const failure = await failureOf(run(session, "DROP TABLE t", {}, context(ms, AbortSignal.abort())));
    expect(failure).toMatchObject({ kind, message });
    expect(server.requests).toEqual([]);
    client?.close();
    await server.close();
    // oxlint-enable no-await-in-loop
  }
  server = await fakeServer();
});

test("a cancel and the end of the call come in any order and are one stop", async () => {
  for (const order of ["cancel, abort", "abort, cancel", "cancel, cancel", "abort alone"]) {
    // oxlint-disable no-await-in-loop -- one server after the other.
    const session = await sessionOver(SILENT);
    const caller = new AbortController();
    const running = failureOf(run(session, "SELECT 1", { runId: "a" }, context(20_000, caller.signal)));
    await until(() => server.requests.length === 1);
    const told: Promise<boolean>[] = [];
    for (const step of order.split(", ")) {
      if (step === "cancel") told.push(session.runs.cancel("a", Date.now() + 5_000));
      else caller.abort();
    }
    expect(await running).toMatchObject({ kind: "cancelled", message: READ_CLOSED });
    expect((await Promise.all(told)).some(Boolean)).toBe(false);
    client?.close();
    await server.close();
    // oxlint-enable no-await-in-loop
  }
  server = await fakeServer();
});

test("rows that are coming are ended by a cancel, whether somebody asks for them or not", async () => {
  for (const isAsked of [true, false]) {
    // oxlint-disable no-await-in-loop -- one server after the other.
    const session = await sessionOver(STALLS);
    const { results } = await run(session, "SELECT newfn(1)", { runId: "a" });
    const [source] = results;
    const limit = { maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 };
    expect((await source?.next(limit))?.rows[0]).toEqual([0]);
    const next = isAsked ? failureOf(source?.next(limit) as Promise<unknown>) : undefined;
    expect(await session.runs.cancel("a", Date.now() + 5_000)).toBe(true);
    if (next !== undefined) expect((await next).message).toBe("The statement was cancelled.");
    expect(await source?.close()).toEqual({});
    await until(() => server.sockets.open === 0);
    expect(await session.runs.cancel("a", Date.now() + 5_000)).toBe(false);
    client?.close();
    await server.close();
    // oxlint-enable no-await-in-loop
  }
  server = await fakeServer();
});

test("a result that is closed before its end lets go of its connection and its name", async () => {
  const session = await sessionOver(STALLS);
  const { results } = await run(session, "SELECT 1", { runId: "a" });
  expect(await results[0]?.close()).toEqual({});
  await until(() => server.sockets.open === 0);
  expect(await session.runs.cancel("a", Date.now() + 5_000)).toBe(false);
});

const BREAKS: Handler = (_, response) => {
  response.destroy();
  return undefined;
};

test.each<[string, Handler, boolean]>([
  ["INSERT INTO t VALUES (1)", BREAKS, true],
  ["SELECT flush_table('t')", BREAKS, true],
  ["SELECT 1", BREAKS, false],
  ["INSERT INTO t VALUES (1)", { body: "<html>" }, true],
  ["INSERT INTO t VALUES (1)", { body: { output: [] } }, true],
  ["INSERT INTO t VALUES (1)", { status: 302, headers: { location: "http://127.0.0.1/" } }, true],
  ["INSERT INTO t VALUES (1)", { status: 408, body: "" }, true],
  ["INSERT INTO t VALUES (1)", { status: 502, body: "" }, true],
  ["INSERT INTO t VALUES (1)", errorAnswer(500, 3001, "It failed"), true],
  ["INSERT INTO t VALUES (1)", errorAnswer(400, 4001, "Table not found"), false],
  ["SELECT 1", errorAnswer(500, 3001, "It failed"), false],
])("%s that ends without a clear answer says whether it may have run (%#)", async (text, answer, isOpen) => {
  const failure = await failureOf(run(await sessionOver(answer), text));
  expect(failure.message.endsWith(MAY_HAVE_RUN)).toBe(isOpen);
  expect(failure.message).not.toContain("undefined");
});

test("a list of rows that breaks off is told as one, and no count is stated", async () => {
  const session = await sessionOver((request, response) => {
    STALLS(request, response);
    setTimeout(() => response.destroy(), 20);
    return undefined;
  });
  const answer = await run(session, "INSERT INTO t VALUES (1)");
  const failure = await failureOf(readAll(answer));
  expect(failure.message).not.toContain("may have been carried out");
  expect(await answer.results[0]?.close()).toEqual({});
});

test.each<[string, Handler]>([
  ["SELECT 1", ROWS],
  ["INSERT INTO t VALUES (1)", affected(1)],
  ["SELECT 1", errorAnswer(400, 4001, "Table not found")],
])("a run that is over leaves no timer and nothing on the call's signal (%#)", async (text, answer) => {
  const session = await sessionOver(answer);
  const { signal } = new AbortController();
  const [set, cleared] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "clearTimeout")];
  try {
    await run(session, text, {}, context(77_000, signal)).then(readAll, () => undefined);
    const own = set.mock.results.filter((_, at) => {
      const ms = Number(set.mock.calls[at]?.[1]);
      return ms > 70_000 && ms <= 77_000;
    });
    expect(own).toHaveLength(1);
    expect(cleared.mock.calls.map(([timer]) => timer as unknown)).toContain(own[0]?.value);
    expect(getEventListeners(signal, "abort")).toEqual([]);
  } finally {
    set.mockRestore();
    cleared.mockRestore();
  }
});

test("a document that stays text is named also where it comes behind the first rows", async () => {
  const deep = `${"[".repeat(300)}1${"]".repeat(300)}`;
  const head =
    '{"output":[{"records":{"schema":{"column_schemas":[{"name":"n","data_type":"Int64"},{"name":"j","data_type":"Json"}]},"rows":[';
  const session = await sessionOver((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write(`${head}[1,[1]],${" ".repeat(100)}`);
    setTimeout(() => response.end(`[2,${deep}]],"total_rows":2}}],"execution_time_ms":1}`), 30);
    return undefined;
  });
  const { rows, end } = await readAll(await run(session, "SELECT n, j FROM t"));
  expect(rows).toEqual([
    [1, [1]],
    [2, deep],
  ]);
  expect(end?.warnings?.map(({ message }) => message).join()).toContain("j");
});
