/**
 * A result read from the server as Studio asks for it, over the real mysql2 driver and a server that sends no faster
 * than it is read (tests/helpers/wire-server.ts): how much of a large result the driver takes, what a page that is full
 * early does to its statement, and what only the end of a large result tells.
 *
 * A result that ends within its first part is answered whole, which the package's other tests hold.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import zlib from "node:zlib";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type ExecuteRequest,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import mysql2 from "mysql2";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { ROW_TOO_LARGE } from "../../src/errors";
import { MYSQL_FUNCTIONS } from "../../src/overlay";
import { mysqlProviderImpl } from "../../src/provider";
import { type CallerConnection, CallerStatement } from "../../src/reading";
import { MysqlSession } from "../../src/session";
import { type FakePromiseConnection, fakeCore } from "../helpers/fake-command";
import { openContext, recordingEgress } from "../helpers/open-context";
import {
  brokenFrame,
  columns,
  endOfRows,
  failure,
  ok,
  rawPacket,
  rows,
  together,
  type WireAnswer,
  type WireColumn,
  type WireServer,
  type WireSession,
  type WireStep,
  wireServer,
} from "../helpers/wire-server";

const LONG = 3;
const JSON_TYPE = 245;
const BLOB = 252;
const VAR_STRING = 253;

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
    await cleanup();
  }
});

/** A pool of one connection, so a statement that left it unfit, or never gave it back, fails the next one. */
const ONE_CONNECTION = { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 };

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: envReader([], () => undefined),
    socketEgress: recordingEgress(),
  };
}

/**
 * The served record on a session with a server that answers with `answerTo`, on compressed connections where asked, or
 * through a connection string with `options`.
 */
async function opened(
  answerTo: (sql: string, session: WireSession) => WireAnswer | undefined,
  context: Partial<Omit<OpenContext, "connection">> = { pool: ONE_CONNECTION },
  {
    compressed = false,
    options = compressed ? "compress=true" : undefined,
  }: { compressed?: boolean; options?: string } = {},
) {
  const server = await wireServer(answerTo, { compressed });
  cleanups.push(() => server.close());
  const provider = serve(defineProvider(manifest, mysqlProviderImpl(), MYSQL_FUNCTIONS));
  const connection = options
    ? { connectionString: `mysql://reader@db.example.test:${server.port}/app?${options}` }
    : { host: "db.example.test", port: server.port, user: "reader", password: randomUUID(), database: "app" };
  const { handle } = await provider.open(openContext(connection, context));
  cleanups.push(() => provider.close(handle, callContext()));
  return {
    server,
    execute: (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
      provider.console.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext()),
    cancel: (runId: string) => provider.console.cancel?.(handle, { runId }, callContext()),
    databases: () => provider.objects?.tree?.(handle, { action: "containers" }, callContext()),
    transaction: (action: "begin" | "commit" | "rollback" | "state") =>
      provider.console.transaction?.(handle, { action }, callContext()),
  };
}

/** One page of the answer's first result, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
  return pumpPage(
    answer.results[0] as ResultSource,
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );
}

/**
 * The rows that follow, read on until the source says the end. It may say it with the last row or with a pull after it:
 * the end of a result can reach the driver later than its last row.
 */
async function restOf(source: ResultSource, limit: BatchLimit): Promise<(readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- each pull answers the rows after the one before.
    const batch = await source.next(limit);
    rows.push(...batch.rows);
    done = batch.done;
  }
  return rows;
}

/** What a host asks one pull for. */
const PULL: BatchLimit = { maxRows: 100_000, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes };

/** Settles once the server has `count` connections, or fails. */
async function openOn(server: WireServer, count: number): Promise<void> {
  const until = performance.now() + 3_000;
  // oxlint-disable-next-line no-await-in-loop -- the end of a connection is waited for.
  while (server.open() !== count && performance.now() < until) await new Promise((done) => setTimeout(done, 5));
  expect(server.open()).toBe(count);
}

/** What `call` rejected with. */
async function thrownBy(call: () => Promise<unknown>): Promise<Error> {
  try {
    await call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the call did not fail");
}

const kindOf = (error: Error): unknown =>
  (Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as { kind?: unknown } | undefined)?.kind;

const BIG = "SELECT id, body FROM big";
const FIELDS: readonly WireColumn[] = [
  ["id", LONG],
  ["body", VAR_STRING],
];
const LETTERS = "x".repeat(1_000);
/** More rows than the network between the two holds: about 40 MB of them. */
const MANY = 40_000;

/** How many rows a test's server handed to the network. */
interface Written {
  rows: number;
}

/** `count` rows of about a kilobyte each, a hundred in each step, their ids from 1. */
function* bigRows(count: number, written: Written = { rows: 0 }): Generator<WireStep> {
  for (let first = 1; first <= count; first += 100) {
    const length = Math.min(100, count - first + 1);
    written.rows += length;
    yield rows(Array.from({ length }, (_, index) => [String(first + index), LETTERS]));
  }
}

/** The whole answer of `big` with `count` rows. */
function* big(count: number, written?: Written): Generator<WireStep> {
  yield columns(FIELDS);
  yield* bigRows(count, written);
  yield endOfRows();
}

/** A small second statement, answered on the one connection the first gave back. */
const SMALL = "SELECT id FROM small";
const small = (sql: string): WireAnswer | undefined =>
  sql === SMALL ? [columns([["id", VAR_STRING]]), rows([["7"]]), endOfRows()] : undefined;

describe("a result too large for its first part", () => {
  test("the server keeps the rows nobody asked for yet, and the answer states no count", async () => {
    const written = { rows: 0 };
    const { execute } = await opened((sql) => (sql === BIG ? big(MANY, written) : small(sql)));

    const answer = await execute(BIG);

    expect(written.rows).toBeLessThan(MANY / 2);
    expect(answer.results.length).toBe(1);
    const source = answer.results[0] as ResultSource;
    expect(source.columns).toEqual([
      { name: "id", type: "int" },
      { name: "body", type: "varchar" },
    ]);
    expect("rowCount" in source).toBe(false);
    const batch = await source.next({ maxRows: 100_000, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes });
    expect(batch.done).toBe(false);
    expect(batch.rows[0]).toEqual([1, LETTERS]);
    expect(written.rows).toBeLessThan(MANY / 2);
    expect(await source.close()).toEqual({ rowCount: MANY });
    expect(written.rows).toBe(MANY);
  });

  test("a statement with values is read the same way", async () => {
    const statement = "SELECT id, body FROM big WHERE id > ?";
    const written = { rows: 0 };
    const { execute } = await opened((sql) =>
      sql === statement
        ? (function* prepared() {
            yield columns([["body", VAR_STRING]]);
            for (written.rows = 0; written.rows < MANY; written.rows += 100) {
              yield rows(Array.from({ length: 100 }, () => [LETTERS]));
            }
            yield endOfRows();
          })()
        : small(sql),
    );

    const answer = await execute(statement, { params: [0] });

    expect(written.rows).toBeLessThan(MANY / 2);
    const page = await pageOf(answer, 10);
    expect(page.rows[9]).toEqual([LETTERS]);
    expect(page.sourceEnd).toEqual({ rowCount: MANY });
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
  });

  test("each row is read once and in its order", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? big(3_000) : undefined));

    const page = await pageOf(await execute(BIG));

    expect(page.rows.map(([id]) => id)).toEqual(Array.from({ length: 3_000 }, (_, index) => index + 1));
    expect(page.end).toBe("done");
    expect(page.sourceEnd).toEqual({ rowCount: 3_000 });
  });

  test("many small rows make the driver wait as few large ones do", async () => {
    const numbers = 60 * ROW_QUEUE_ROWS;
    const thousand = rows(Array.from({ length: 1_000 }, () => ["1"]));
    const { execute } = await opened((sql) =>
      sql === "SELECT id FROM numbers"
        ? [columns([["id", LONG]]), ...Array.from({ length: numbers / 1_000 }, () => thousand), endOfRows()]
        : undefined,
    );

    const answer = await execute("SELECT id FROM numbers");
    expect("rowCount" in (answer.results[0] as ResultSource)).toBe(false);
    const page = await pageOf(answer, 25_000);

    expect(page.rows.length).toBe(25_000);
    expect(page.sourceEnd).toEqual({ rowCount: numbers });
  });

  test.each([
    ["bytes", BLOB, true, LETTERS],
    ["documents", JSON_TYPE, false, JSON.stringify({ body: LETTERS })],
  ] as const)("%s count with their size", async (_what, type, binary, cell) => {
    const written = { rows: 0 };
    const { execute } = await opened((sql) =>
      sql === "SELECT body FROM files"
        ? (function* files() {
            yield columns([["body", type, binary]]);
            for (written.rows = 0; written.rows < MANY; written.rows += 100) {
              yield rows(Array.from({ length: 100 }, () => [cell]));
            }
            yield endOfRows();
          })()
        : undefined,
    );

    const answer = await execute("SELECT body FROM files");

    expect(written.rows).toBeLessThan(MANY / 2);
    expect((await pageOf(answer, 1)).rows).toEqual([[binary ? Buffer.from(cell) : { body: LETTERS }]]);
  });

  test.each([
    // Each row counts 800 bytes for its cells and takes 104 on the wire: the queue is full after 328 of them, and the
    // others and the end come with them.
    { size: "bytes", width: 100, count: 400 },
    { size: "rows", width: 1, count: ROW_QUEUE_ROWS },
  ])("one of as many $size as the queue holds is one too, though its end came with it", async ({ width, count }) => {
    const names = Array.from({ length: width }, (_, index): WireColumn => [`c${index}`, VAR_STRING]);
    const cells = (length: number) =>
      Array.from({ length }, (_, index) => [String(index), ...Array<string>(width - 1).fill("")]);
    const { execute } = await opened((sql) => {
      const length = Number(sql.split(" LIMIT ")[1] ?? 0);
      return length > 0 ? [columns(names), together(rows(cells(length)), endOfRows())] : undefined;
    });

    const large = await execute(`SELECT * FROM wide LIMIT ${count}`);
    expect("rowCount" in (large.results[0] as ResultSource)).toBe(false);
    const page = await pageOf(large);
    expect(page.rows.map(([first]) => first)).toEqual(cells(count).map(([first]) => first));
    expect(page.sourceEnd).toEqual({ rowCount: count });

    const less = width === 1 ? count - 1 : 300;
    const small = await execute(`SELECT * FROM wide LIMIT ${less}`);
    expect((small.results[0] as ResultSource).rowCount).toBe(less);
    expect((await pageOf(small)).rows).toHaveLength(less);
  });

  test("cells that hold nothing count too, in the first result and in the ones after it", async () => {
    const names = Array.from({ length: 1_000 }, (_, index): WireColumn => [`c${index}`, VAR_STRING]);
    const empties = rows(Array.from({ length: 100 }, () => Array<string>(1_000).fill("")));
    // A megabyte, which no one read of a socket holds: the end is never there with the rows that fill the queue.
    const many = Array<WireStep>(10).fill(empties);
    const { execute } = await opened((sql) => {
      if (sql === "SELECT * FROM empties") return [columns(names), ...many, endOfRows()];
      if (sql !== "CALL empties()") return undefined;
      return [columns([["n", VAR_STRING]]), rows([["1"]]), endOfRows(true), columns(names), empties, endOfRows()];
    });

    const answer = await execute("SELECT * FROM empties");
    expect("rowCount" in (answer.results[0] as ResultSource)).toBe(false);
    expect((await pageOf(answer)).rows.length).toBe(1_000);
    expect((await pageOf(await execute("CALL empties()"))).sourceEnd).toEqual({ rowCount: 1, laterResults: 1 });
  });

  test("a page that is full early reads its statement to the end, which has then done all it does", async () => {
    const written = { rows: 0 };
    const { server, execute } = await opened((sql) => (sql === BIG ? big(MANY, written) : small(sql)));

    const answer = await execute(BIG, { runId: "run-1" });
    // It says so, and a host that needs the statement whole closes it after the rows it wants.
    expect(answer.results[0]?.runsWhole).toBe(true);
    const page = await pageOf(answer, 10);

    expect(page.rows.length).toBe(10);
    expect(page.end).toBe("row-limit");
    expect(written.rows).toBe(MANY);
    expect(page.sourceEnd).toEqual({ rowCount: MANY });
    expect(server.statements.filter(({ sql }) => sql.startsWith("KILL"))).toEqual([]);
    // The pool of one connection answers the next statement.
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
  });

  test("a statement keeps its run id until its source is closed, so a cancel reaches it between two pulls", async () => {
    const { execute, cancel } = await opened(
      (sql, session) =>
        sql === BIG
          ? (function* endless() {
              yield columns(FIELDS);
              while (!session.killed) yield* bigRows(100);
              yield failure(1317, "Query execution was interrupted");
            })()
          : undefined,
      {},
    );

    const answer = await execute(BIG, { runId: "run-1" });
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    const error = await thrownBy(() => pageOf(answer));

    expect(error.message).toBe("Query was cancelled");
    expect(kindOf(error)).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("a connection keeps no listener of the statements it ran", async () => {
    const Connection = (mysql2 as unknown as { Connection: { prototype: { query(): unknown } } }).Connection;
    const query = spyOn(Connection.prototype, "query");
    cleanups.push(async () => query.mockRestore());
    const { execute } = await opened((sql) => (sql === BIG ? big(1_000) : undefined));
    const listeners = () => {
      const connection = query.mock.contexts.at(-1) as unknown as NodeJS.EventEmitter;
      return connection.eventNames().map((name) => [name, connection.listenerCount(name)]);
    };

    await pageOf(await execute(BIG), 1);
    const afterOne = listeners();
    for (let statements = 0; statements < 3; statements += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one connection, one statement at a time.
      await pageOf(await execute(BIG), 1);
    }

    expect(listeners()).toEqual(afterOne);
  });
});

describe("the documents of a large result", () => {
  const DOCS = "SELECT id, doc FROM docs";

  /** An answer of one result: `cells` in columns of `fields`. */
  const result = (fields: readonly WireColumn[], cells: readonly (readonly (string | null)[])[]): WireAnswer => [
    columns(fields),
    rows(cells),
    endOfRows(),
  ];

  test.each([
    ["text", DOCS, []],
    ["prepared", `${DOCS} WHERE 'x' = ?`, ["x"]],
  ])(
    "a %s statement's are read as their rows are asked for, a part at a time",
    async (_protocol, statement, params) => {
      const count = 4_000;
      const { execute } = await opened((sql) =>
        sql === statement
          ? result(
              [
                ["id", VAR_STRING],
                ["doc", JSON_TYPE],
              ],
              Array.from({ length: count }, (_, id) => [String(id), `{"letters": "${LETTERS}"}`]),
            )
          : undefined,
      );
      const parse = spyOn(JSON, "parse");
      cleanups.push(async () => parse.mockRestore());
      const parsed = () => parse.mock.calls.filter(([text]) => String(text).startsWith('{"letters"')).length;

      const source = (await execute(statement, { params })).results[0] as ResultSource;
      expect(parsed()).toBe(0);

      const { rows: read } = await source.next(PULL);
      expect(read[1]).toEqual(["1", { letters: LETTERS }]);
      expect(parsed()).toBe(read.length);
      expect(read.length * LETTERS.length).toBeLessThanOrEqual(ROW_QUEUE_BYTES);

      expect(await source.close()).toEqual({ rowCount: count });
      expect(parsed()).toBe(read.length);
    },
  );

  test("they are the values mysql2 makes of them", async () => {
    const texts = [
      "null",
      "7",
      '"a"',
      "[]",
      '{"a": {"b": [1.5, 0, 1e3, true, null]}}',
      "[9007199254740991, 9007199254740992, -9007199254740993, 12345678901234567890]",
      "[12345678901234567890.5, 1234567890123456e4]",
      '{"9007199254740993": "9007199254740993", "é\\"1234567890123456789": 1234567890123456789}',
    ];
    const { server, execute } = await opened((sql) =>
      sql === DOCS
        ? result(
            [["doc", JSON_TYPE]],
            texts.map((text) => [text]),
          )
        : undefined,
    );
    const direct = mysql2.createConnection({ host: "127.0.0.1", port: server.port, supportBigNumbers: true });
    cleanups.push(async () => direct.destroy());
    const [read] = await direct.promise().query({ sql: DOCS, rowsAsArray: true });

    expect((await pageOf(await execute(DOCS))).rows).toEqual(read as unknown[][]);
    expect((read as unknown[][])[5]).toEqual([
      [9007199254740991, "9007199254740992", "-9007199254740993", "12345678901234567890"],
    ]);
  });

  test("those of a row of very many items stay the server's text, and the result says so", async () => {
    const statement = "SELECT id, doc, doc AS doc, body, last, none FROM docs";
    const manyObjects = `[${Array(500_000).fill('{"34": 1}').join(", ")}]`;
    const manyLists = `[${Array(ROW_MAX_PARTS + 1)
      .fill("[1]")
      .join(", ")}]`;
    const { execute } = await opened((sql) =>
      sql === statement
        ? result(
            [
              ["id", LONG],
              ["doc", JSON_TYPE],
              ["doc", JSON_TYPE],
              ["body", VAR_STRING],
              ["last", JSON_TYPE],
              ["none", JSON_TYPE],
            ],
            [
              ["1", '{"n": 9007199254740993}', "[1, 2]", "[1]", "1", "[]"],
              ["2", manyObjects, "[1, 2]", "[2]", "2", null],
              ["3", '{"n": 9007199254740993}', manyLists, "[3]", "3", null],
              ["4", '{"n": 9007199254740995}', "null", "[4]", null, null],
            ],
          )
        : undefined,
    );

    const answer = await execute(statement);
    const { rows: read, sourceEnd } = await pageOf(answer);

    expect(read).toEqual([
      [1, { n: "9007199254740993" }, [1, 2], "[1]", 1, []],
      [2, manyObjects, "[1, 2]", "[2]", "2", null],
      [3, '{"n": 9007199254740993}', manyLists, "[3]", "3", null],
      [4, { n: "9007199254740995" }, null, "[4]", null, null],
    ]);
    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual([
      "id",
      "doc",
      "doc (2)",
      "body",
      "last",
      "none",
    ]);
    expect(sourceEnd).toEqual({ rowCount: 4, warnings: [staysTextWarning(["doc", "doc (2)", "last"])] });
  });

  test("a large one of few items is read, and a text of very many is none of them", async () => {
    const letters = "x".repeat(2 * BATCH_MAX_BYTES);
    const commas = ",".repeat(2 * BATCH_MAX_BYTES);
    const { execute } = await opened((sql) =>
      sql === DOCS
        ? result(
            [
              ["doc", JSON_TYPE],
              ["body", VAR_STRING],
            ],
            [[`{"s": "${letters}"}`, commas]],
          )
        : undefined,
    );

    const { rows: read, sourceEnd } = await pageOf(await execute(DOCS));

    expect(read).toEqual([[{ s: letters }, commas]]);
    expect(sourceEnd).toEqual({ rowCount: 1 });
  });

  test("those of each small result of a statement are read, behind one that has no rows too", async () => {
    const { execute } = await opened((sql) =>
      sql === "CALL docs()"
        ? [
            ok(1, true),
            columns([["doc", JSON_TYPE]]),
            rows([["[1]"]]),
            endOfRows(true),
            columns([
              ["body", VAR_STRING],
              ["doc", JSON_TYPE],
            ]),
            rows([["[2]", "[2]"]]),
            endOfRows(true),
            ok(),
          ]
        : undefined,
    );

    const { results } = await execute("CALL docs()");

    expect(await restOf(results[0] as ResultSource, PULL)).toEqual([[[1]]]);
    expect(await restOf(results[1] as ResultSource, PULL)).toEqual([["[2]", [2]]]);
  });

  test.each([
    { size: "small", count: 1 },
    { size: "large", count: 2_000 },
  ])("one that is no JSON fails its $size result, and its connection goes on", async ({ count }) => {
    const { server, execute } = await opened((sql) =>
      sql === DOCS
        ? result(
            [
              ["doc", JSON_TYPE],
              ["body", VAR_STRING],
            ],
            Array(count).fill(['{"n":', LETTERS]),
          )
        : small(sql),
    );

    const error = await thrownBy(async () => pageOf(await execute(DOCS)));

    expect(error.message).toContain("JSON");
    expect(kindOf(error)).toBe("database");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(1);
  });

  test.each([
    ["jsonStrings=true", "[1]"],
    ["typeCast=false", Buffer.from("[1]")],
  ])("a connection string that names %s has them as it says", async (options, cell) => {
    const { execute } = await opened(
      (sql) => (sql === DOCS ? result([["doc", JSON_TYPE]], [["[1]"]]) : undefined),
      { pool: ONE_CONNECTION },
      { options },
    );

    expect((await pageOf(await execute(DOCS))).rows).toEqual([[cell]]);
  });

  /** A statement over a connection that answers it with one row of one document, in a column as MariaDB has it. */
  function onMariaDb(text: string): CallerStatement {
    const column = { name: "doc", columnType: BLOB, extendedFormat: "json" };
    const answer = async () => [[[text]], [column]];
    const connection: FakePromiseConnection = { query: answer, execute: answer };
    return new CallerStatement(fakeCore(() => connection) as unknown as CallerConnection, DOCS, undefined, () => {});
  }

  test("a document of MariaDB is read too, which comes as a text that is marked as one", async () => {
    const statement = onMariaDb('{"a": [1]}');
    await statement.firstPart();

    expect((await statement.next()).rows).toEqual([[{ a: [1] }]]);
  });

  test("the values of a row that was handed over are not kept while the next one is not asked for", async () => {
    const statements: CallerStatement[] = [];
    const answered: WeakRef<object>[] = [];
    const readOne = async (): Promise<void> => {
      const statement = onMariaDb('{"a": [1]}');
      await statement.firstPart();
      const [row] = (await statement.next()).rows as [[object]];
      answered.push(new WeakRef(row[0]));
      statements.push(statement);
    };
    // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
    for (let count = 0; count < 50; count += 1) await readOne();
    await Bun.sleep(0);
    Bun.gc(true);

    // The collector may take a few of them for used, those the last calls worked on.
    expect(answered.filter((value) => value.deref() !== undefined).length).toBeLessThan(10);
    expect(statements).toHaveLength(50);
  });
});

describe("a statement that fails", () => {
  /** `count` rows of `big` and then the refusal a function's SIGNAL answers. */
  function* failing(count: number): Generator<WireStep> {
    yield columns(FIELDS);
    yield* bigRows(count);
    yield failure(1644, "no such order");
  }

  test("after the first rows of a large result it is the statement's own failure, told once", async () => {
    const { server, execute } = await opened((sql) => (sql === BIG ? failing(3_000) : small(sql)));
    const answer = await execute(BIG);

    const error = await thrownBy(() => pageOf(answer));

    expect(error).not.toBeInstanceOf(AggregateError);
    expect(error.message).toBe("no such order");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(1);
  });

  test("while the rest is read to nobody it fails the page", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? failing(MANY) : undefined));
    const answer = await execute(BIG);

    expect((await thrownBy(() => pageOf(answer, 10))).message).toBe("no such order");
  });

  test("with a connection that ends while its rows are read it is a lost connection, and the next statement gets another", async () => {
    const { server, execute } = await opened((sql, session) =>
      sql === BIG
        ? (function* dropping() {
            yield columns(FIELDS);
            yield* bigRows(3_000);
            yield () => session.drop();
          })()
        : small(sql),
    );
    const answer = await execute(BIG);

    expect((await thrownBy(() => pageOf(answer))).message).toBe("Connection lost: The server closed the connection.");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(2);
  });

  test("with a connection that ends before its answer it is a lost connection too", async () => {
    const { execute } = await opened((sql, session) => (sql === BIG ? [() => session.drop()] : small(sql)));

    expect((await thrownBy(() => execute(BIG))).message).toBe("Connection lost: The server closed the connection.");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
  });

  test.each([
    ["text", []],
    ["prepared", ["x"]],
  ])("a %s statement of a transaction whose connection is gone is refused", async (_protocol, params) => {
    const { execute, transaction } = await opened((sql, session) =>
      sql === BIG ? [() => session.drop()] : small(sql),
    );
    await transaction("begin");
    await thrownBy(() => execute(BIG, { transaction: true }));

    const error = await thrownBy(() => execute("SELECT ?", { transaction: true, params }));

    expect(error.message).toBe("Can't add new command when connection is in closed state");
  });

  test("with a value mysql2 will not send leaves no listener on its connection", () => {
    const core = Object.assign(new EventEmitter(), {
      execute: () => {
        throw new TypeError("Bind parameters must not contain undefined. To pass SQL NULL specify JS null");
      },
    });

    expect(() => new CallerStatement(core as unknown as CallerConnection, "SELECT ?", [undefined], () => {})).toThrow(
      TypeError,
    );
    expect(core.listenerCount("error")).toBe(0);
  });

  test("more values than a statement prepared before takes are refused, and its connection goes on", async () => {
    const statement = "SELECT id FROM small WHERE id = ?";
    const { server, execute } = await opened((sql) =>
      sql === statement ? [columns([["id", VAR_STRING]]), rows([["7"]]), endOfRows()] : small(sql),
    );
    expect((await pageOf(await execute(statement, { params: ["7"] }))).rows).toEqual([["7"]]);

    const error = await thrownBy(() => execute(statement, { params: ["7", "8"] }));

    expect(error.message).toBe("Too many bind parameters: expected at most 1, received 2");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(1);
  });
});

describe("a row that is large by itself", () => {
  const FILES = "SELECT id, body FROM files";
  const MIB = 1_048_576;
  const text = (mib: number) => "x".repeat(mib * MIB);

  /** What a host pulls, one that reads the size of a row still to come where `readsNextRowBytes`. */
  const pullOf = (readsNextRowBytes?: true): BatchLimit => ({
    maxRows: 100,
    maxBytes: BATCH_MAX_BYTES,
    measure: encodedRowBytes,
    ...(readsNextRowBytes && { readsNextRowBytes }),
  });

  /** A session with a server that answers `FILES` with `steps`, and what mysql2 said of packets out of their order. */
  async function openedOn(...steps: readonly WireStep[]) {
    const warned = spyOn(console, "error");
    cleanups.push(async () => warned.mockRestore());
    return { ...(await opened((sql) => (sql.startsWith(FILES) ? steps : small(sql)))), warned };
  }

  // One packet, and three of them.
  test.each([
    ["text", 3, [], 3],
    ["prepared", 3, ["x"], 3],
    ["text", 34, [], 16],
    ["prepared", 34, ["x"], 16],
  ])(
    "of a %s statement and %d MiB: its size is said before it is read, and it is read once it is asked for",
    async (_protocol, mib, params, said) => {
      const files = rows([
        ["1", text(mib)],
        ["2", "small"],
      ]);
      const { execute, warned } = await openedOn(
        columns([
          ["id", VAR_STRING],
          ["body", VAR_STRING],
        ]),
        files,
        endOfRows(),
      );

      const statement = params.length === 0 ? FILES : `${FILES} WHERE body <> ?`;
      const source = (await execute(statement, { params })).results[0] as ResultSource;
      const { nextRowBytes, ...batch } = await source.next(pullOf(true));

      expect(batch).toEqual({ rows: [], done: false });
      // Of a row in several packets the first one's size is known.
      expect(Math.round(nextRowBytes! / MIB)).toBe(said);
      expect(await source.next(pullOf(true))).toEqual({ rows: [["1", text(mib)]], done: false });
      expect(await restOf(source, pullOf(true))).toEqual([["2", "small"]]);
      expect(await source.close()).toEqual({ rowCount: 2 });
      expect(warned).not.toHaveBeenCalled();
    },
  );

  test("a host that does not read its size is answered the row", async () => {
    const { execute } = await openedOn(
      columns(FIELDS),
      rows([
        ["1", "a"],
        ["2", text(3)],
      ]),
      endOfRows(),
    );
    const source = (await execute(FILES)).results[0] as ResultSource;

    expect(await source.next(pullOf())).toEqual({ rows: [[1, "a"]], done: false });
    expect((await source.next(pullOf())).rows).toEqual([[2, text(3)]]);
    await source.close();
  });

  /** How many bytes each memory that was taken for a row by itself still has. */
  function memories() {
    const taken = spyOn(Buffer, "allocUnsafeSlow");
    cleanups.push(async () => taken.mockRestore());
    return () => taken.mock.results.map(({ value }) => (value as Buffer).buffer.byteLength);
  }

  test("its binary values are answered whole", async () => {
    const body = Buffer.from(text(3)).fill(0xc3, 7, 2 * MIB);
    const file: WireStep = (connection) => {
      const lengthOf = (value: Buffer) =>
        Buffer.from([0xfd, value.length & 255, (value.length >> 8) & 255, value.length >> 16]);
      connection.writePacket(rawPacket(Buffer.concat([lengthOf(body), body])));
    };
    const { execute } = await openedOn(columns([["body", BLOB, true]]), file, endOfRows());
    const left = memories();

    const page = await pageOf(await execute(FILES));

    expect(Buffer.compare(page.rows[0]![0] as Buffer, body)).toBe(0);
    // They lie in the packet they came in.
    expect(left()).toEqual([4 + 4 + body.length]);
  });

  test("a small binary value beside a large text does not keep the memory they came in", async () => {
    const key = "\x11\x22\x33\x44";
    const described = columns([
      ["id", BLOB, true],
      ["body", VAR_STRING],
    ]);
    const { execute } = await openedOn(described, rows([[key, text(3)]]), endOfRows());
    const left = memories();

    const page = await pageOf(await execute(FILES));

    expect(page.rows).toEqual([[new Uint8Array(Buffer.from(key)), text(3)]]);
    expect(left()).toEqual([0]);
  });

  test.each([3, 34, 65])(
    "one of %d MiB that was said and is not asked for is passed over, and its statement runs to its end",
    async (mib) => {
      const { server, execute, warned } = await openedOn(
        columns(FIELDS),
        rows([["1", "a"]]),
        rows([
          ["2", text(mib)],
          ["3", "c"],
        ]),
        endOfRows(true),
        ok(1),
      );
      const source = (await execute(FILES)).results[0] as ResultSource;
      expect(await source.next(pullOf(true))).toMatchObject({ rows: [[1, "a"]], done: false });
      const left = memories();

      expect(await source.close()).toEqual({ rowCount: 3 });

      expect(left()).toEqual([]);
      expect(warned).not.toHaveBeenCalled();
      expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
      expect(server.statements.at(-1)!.sql).toBe(SMALL);
    },
  );

  test("one larger than 64 MiB that is asked for is refused once its statement ran to its end, inside its transaction", async () => {
    let isAtItsEnd = false;
    const { server, execute, transaction, warned } = await openedOn(
      columns(FIELDS),
      rows([
        ["1", "a"],
        ["2", text(65)],
      ]),
      ...bigRows(5_000),
      () => {
        isAtItsEnd = true;
      },
      endOfRows(),
    );
    await transaction("begin");
    const answer = await execute(FILES, { transaction: true });
    const source = answer.results[0] as ResultSource;
    expect(await source.next(pullOf())).toEqual({ rows: [[1, "a"]], done: false });
    const left = memories();

    const error = await thrownBy(() => source.next(pullOf()));

    expect(error.message).toBe(ROW_TOO_LARGE);
    expect(kindOf(error)).toBe("query");
    expect(isAtItsEnd).toBe(true);
    // The packets it had come in, before it was too large.
    expect(new Set(left())).toEqual(new Set([0]));
    expect(await source.close()).toMatchObject({ rowCount: 5_002, sessionState: "in-transaction" });
    expect((await pageOf(await execute(SMALL, { transaction: true }))).rows).toEqual([["7"]]);
    expect(await transaction("commit")).toMatchObject({ sessionState: "not-in-transaction" });
    expect(server.sessions()).toBe(1);
    expect(warned).not.toHaveBeenCalled();
  });

  test.each<[string, WireStep, string]>([
    ["its statement fails", failure(1644, "the write failed"), "the write failed"],
    [
      "its connection ends",
      (_connection, session) => session.drop(),
      "Connection lost: The server closed the connection.",
    ],
  ])("after one larger than 64 MiB %s: that is what is told", async (_what, step, message) => {
    const { execute } = await openedOn(columns(FIELDS), rows([["1", text(65)]]), step);

    const error = await thrownBy(async () => pageOf(await execute(FILES)));

    expect(error.message).toBe(message);
  });

  test("one of the session's own reads is read whole, on a connection that ran a statement before", async () => {
    const name = "n".repeat(2 * MIB);
    const answered: Record<string, string> = { "SHOW DATABASES": name, "SELECT DATABASE() AS name": "app" };
    const { execute, databases } = await opened((sql) =>
      answered[sql] === undefined
        ? small(sql)
        : [columns([["name", VAR_STRING]]), rows([[answered[sql]]]), endOfRows()],
    );
    await pageOf(await execute(SMALL));

    expect(await databases()).toMatchObject({ containers: [{ name }] });
  });

  test("one of a later result is counted with it, and lets go of the rows held beside the first", async () => {
    const other: readonly WireStep[] = [columns([["n", VAR_STRING]]), rows([["1"], ["2"]])];
    const { execute, warned } = await openedOn(
      ...[...other, endOfRows(true)],
      ...[columns(FIELDS), rows([["1", text(65)]]), endOfRows(true)],
      ...[...other, endOfRows(true), ok()],
    );

    const answer = await execute(FILES);
    const page = await pageOf(answer);

    expect(answer.results.length).toBe(1);
    expect(page.rows).toEqual([["1"], ["2"]]);
    expect(page.sourceEnd).toEqual({ rowCount: 2, laterResults: 2 });
    expect(warned).not.toHaveBeenCalled();
  });

  test("with a connection that ends inside it, it is a lost connection", async () => {
    const { execute } = await openedOn(columns(FIELDS), rows([["1", text(3)]]), (_connection, session) =>
      session.drop(),
    );

    const error = await thrownBy(async () => pageOf(await execute(FILES)));

    expect(error.message).toBe("Connection lost: The server closed the connection.");
  });
});

describe("a compressed connection", () => {
  const TOO_LARGE = "x".repeat(65 * 1_048_576);

  test("answers small rows, large ones and a refusal as any other does", async () => {
    const texts = ["a", "b".repeat(300_000), "c".repeat(3 * 1_048_576), "d".repeat(20 * 1_048_576)];
    const fits = [columns(FIELDS), rows(texts.map((text, at) => [String(at), text])), endOfRows()];
    const tooLarge = [columns(FIELDS), rows([["1", TOO_LARGE]]), endOfRows()];
    const warned = spyOn(console, "error");
    cleanups.push(async () => warned.mockRestore());
    const answers: Record<string, WireAnswer> = { [BIG]: fits, [`${BIG} WHERE id = 1`]: tooLarge };
    const { execute } = await opened((sql) => answers[sql] ?? small(sql), undefined, { compressed: true });

    expect((await pageOf(await execute(BIG))).rows).toEqual(texts.map((text, at) => [at, text]));
    expect((await thrownBy(async () => pageOf(await execute(`${BIG} WHERE id = 1`)))).message).toBe(ROW_TOO_LARGE);
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(warned).not.toHaveBeenCalled();
  });

  /** What each pull of a row answers of `answer`, one row a pull, where the reader takes its time before each. */
  async function readSlowly(answer: WireAnswer, pulls: number) {
    const { execute } = await opened((sql) => (sql === BIG ? answer : small(sql)), undefined, { compressed: true });
    const inflated = spyOn(zlib, "inflate");
    cleanups.push(async () => inflated.mockRestore());
    const source = (await execute(BIG)).results[0] as ResultSource;
    const ids: unknown[] = [];
    const frames: number[] = [];
    for (let pull = 0; pull < pulls; pull += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another.
      await sleep(20);
      frames.push(inflated.mock.calls.length);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const batch = await source.next({ maxRows: 1, maxBytes: PAGE_MAX_BYTES, measure: encodedRowBytes });
      ids.push(...batch.rows.map(([id]) => id));
    }
    return { source, ids, frames };
  }

  test("inflates what a result waits with only once it is asked for", async () => {
    // A row fills what is held of a result at once, and all of them together take a few kilobytes of the network.
    const row = (at: number) => rows([[String(at), "x".repeat(300_000)]]);
    const answer = [columns(FIELDS), ...Array.from({ length: 40 }, (_, at) => row(at)), endOfRows()];

    const { source, ids, frames } = await readSlowly(answer, 5);

    expect(ids).toEqual([0, 1, 2, 3, 4]);
    expect(frames).toEqual([1, 2, 3, 4, 5]);
    expect(await source.close()).toEqual({ rowCount: 40 });
  });

  test("answers the rows before one that is too large, which nobody asked for yet", async () => {
    const texts = [..."abc"].map((letter) => letter.repeat(300_000));
    const cells = [...texts, TOO_LARGE].map((text, at) => [String(at), text]);

    const { source, ids } = await readSlowly([columns(FIELDS), rows(cells), endOfRows()], 3);

    expect(ids).toEqual([0, 1, 2]);
    const next = () => source.next({ maxRows: 1, maxBytes: PAGE_MAX_BYTES, measure: encodedRowBytes });
    expect((await thrownBy(next)).message).toBe(ROW_TOO_LARGE);
    await source.close();
  });

  test("is closed where a part of an answer cannot be inflated, whatever the server still has for it", async () => {
    const answerTo = (sql: string) => (sql === BIG ? [columns(FIELDS), brokenFrame(8 * 1_048_576)] : small(sql));
    const { server, execute } = await opened(answerTo, undefined, { compressed: true });

    expect((await thrownBy(async () => pageOf(await execute(BIG)))).message).toContain("incorrect header check");

    await openOn(server, 0);
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
  });
});

describe("the connection of a statement that read a lot", () => {
  const answering = (mib: number) => (sql: string) =>
    sql === BIG ? [columns(FIELDS), ...bigRows(mib * 1_024), endOfRows()] : small(sql);

  test.each([
    [3, 1],
    [5, 2],
  ])("after %d MiB the next statement is sent on connection %d", async (mib, connection) => {
    const { server, execute } = await opened(answering(mib));

    const page = await pageOf(await execute(BIG), 10);
    expect(page.sourceEnd).toEqual({ rowCount: mib * 1_024 });
    await execute(SMALL);

    expect(server.statements.at(-1)).toEqual({ sql: SMALL, threadId: connection });
  });

  test("it is used again where a transaction is open on it, until that ended", async () => {
    const { server, execute } = await opened(answering(5));
    await execute("BEGIN");

    await pageOf(await execute(BIG), 10);
    await execute("COMMIT");

    expect(server.statements.at(-1)).toEqual({ sql: "COMMIT", threadId: 1 });
    await execute(SMALL);
    expect(server.statements.at(-1)).toEqual({ sql: SMALL, threadId: 2 });
  });
});

describe("the agent's read", () => {
  const MIB = 1_048_576;
  const BUDGET = { maxRows: 200, maxBytes: 262_144 };
  const AGENT: OpenContext["policy"] = {
    readOnly: true,
    sendsStatements: true,
    allowExternalFileAccess: false,
    refuseWrites: false,
    managed: false,
    literalSeedFile: false,
  };
  const oneValue = (name: string, value: string): WireAnswer => [
    columns([[name, VAR_STRING]]),
    rows([[value]]),
    endOfRows(),
  ];

  /** A session of an agent whose account may only read, with a server that answers `BIG` with `steps`. */
  async function agentOn(steps: Iterable<WireStep>) {
    const { server, execute } = await opened(
      (sql) => {
        if (sql === "SELECT VERSION() AS version") return oneValue("version", "8.4.0");
        if (sql === "SELECT @@version_comment AS version_comment") {
          return oneValue("version_comment", "MySQL Community Server - GPL");
        }
        if (sql === "SELECT dolt_version() AS version") {
          return [failure(1305, "FUNCTION app.dolt_version does not exist")];
        }
        if (sql === "SHOW GRANTS") return oneValue("Grants", "GRANT USAGE ON *.* TO `reader`@`%`");
        return sql === BIG ? steps : small(sql);
      },
      { policy: AGENT },
    );
    const read = (statement: string, budget = BUDGET) => execute(statement, { readOnly: { budget } });
    return { server, read };
  }

  test("a row that is over the budget by itself is refused while most of it is in the server", async () => {
    let isTaken = false;
    const { server, read } = await agentOn([
      columns(FIELDS),
      rows([["1", "a"]]),
      rows([["2", "x".repeat(40 * MIB)]]),
      () => {
        isTaken = true;
      },
      endOfRows(),
    ]);

    const error = await thrownBy(() => read(BIG));

    expect(kindOf(error)).toBe("byte-budget-refusal");
    // The first row, and the first of the packets the second one comes in.
    expect(error.message).toBe("Read-only execution exceeded the byte budget: 16777238 bytes > 262144 allowed");
    expect(isTaken).toBe(false);
    // Its connection is closed, whatever was still on its way: the one left is the editor pool's.
    await openOn(server, 1);
    expect((await read(SMALL)).results[0]).toMatchObject({ rowCount: 1 });
  });

  test("a result over the row budget is refused while its rows wait, and its connection is closed", async () => {
    const written: Written = { rows: 0 };
    const { server, read } = await agentOn(big(MANY, written));

    const error = await thrownBy(() => read(BIG, { maxRows: 20, maxBytes: 100 * MIB }));

    expect(kindOf(error)).toBe("row-budget-refusal");
    await openOn(server, 1);
    expect(written.rows).toBeLessThan(MANY);
  });

  test("a large row within the budget is answered", async () => {
    const { read } = await agentOn([columns(FIELDS), rows([["1", "x".repeat(3 * MIB)]]), endOfRows()]);

    const { rows: read3 } = await pageOf(await read(BIG, { maxRows: 1, maxBytes: 4 * MIB }));

    expect(read3).toEqual([[1, "x".repeat(3 * MIB)]]);
  });

  test("the values its rows are measured by are let go, and made again once the last row came", async () => {
    const count = 3_000;
    const made: WeakRef<object>[] = [];
    let standing: number | undefined;
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const value: unknown = parse(text, reviver);
      if (text.startsWith('{"letters"')) made.push(new WeakRef(value as object));
      if (made.length === count && standing === undefined) {
        Bun.gc(true);
        standing = made.filter((ref) => ref.deref() !== undefined).length;
      }
      return value;
    };
    cleanups.push(async () => (JSON.parse = parse));
    const { read } = await agentOn([
      columns([["doc", JSON_TYPE]]),
      ...Array.from({ length: count }, (_, id) => rows([[`{"letters": "${LETTERS}", "id": ${id}}`]])),
      endOfRows(),
    ]);

    const answer = await read(BIG, { maxRows: count, maxBytes: 10 * MIB });

    expect(made.length).toBe(2 * count);
    // Those of the part that is read right now.
    expect(standing).toBeLessThan(count / 2);
    expect((await pageOf(answer)).rows[1]).toEqual([{ letters: LETTERS, id: 1 }]);
  });

  test("a document of very many items is its text, and the answer says so", async () => {
    const text = `[${Array.from({ length: 400_000 }, () => "[]").join(", ")}]`;
    const { read } = await agentOn([columns([["doc", JSON_TYPE]]), rows([[text], ["[1]"]]), endOfRows()]);

    const answer = await read(BIG, { maxRows: 10, maxBytes: 8 * MIB });

    expect(answer.warnings).toEqual([staysTextWarning(["doc"])]);
    expect((await pageOf(answer)).rows).toEqual([[text], [[1]]]);
  });

  test("a statement that answers a second result is refused, not answered in part", async () => {
    const second: readonly WireStep[] = [columns([["n", VAR_STRING]]), rows([["1"]]), endOfRows(true)];
    const { read } = await agentOn([columns(FIELDS), rows([["1", "a"]]), endOfRows(true), ...second, ok()]);

    const error = await thrownBy(() => read(BIG));

    expect(kindOf(error)).toBe("query");
    expect(error.message).toBe(
      "This statement answered more than one result, and a read-only statement is answered one. Send each SELECT by itself.",
    );
  });

  test("a session that ends in the middle of a result fails the read", async () => {
    const { read } = await agentOn([columns(FIELDS), ...bigRows(100), (_connection, session) => session.drop()]);

    expect((await thrownBy(() => read(BIG))).message).toContain("The server closed the connection");
  });
});

describe("a statement of several results", () => {
  const CALL = "CALL report()";
  const second: readonly WireStep[] = [columns([["n", VAR_STRING]]), rows([["1"], ["2"]]), endOfRows(true)];

  test("a large first result is the answer, and its close counts the results after it", async () => {
    const { execute } = await opened((sql) =>
      sql === CALL
        ? (function* report() {
            yield columns(FIELDS);
            yield* bigRows(3_000);
            yield endOfRows(true);
            yield* second;
            yield* second;
            yield ok();
          })()
        : undefined,
    );

    const answer = await execute(CALL);

    expect(answer.results.length).toBe(1);
    const page = await pageOf(answer);
    expect(page.rows.length).toBe(3_000);
    expect(page.sourceEnd).toEqual({ rowCount: 3_000, laterResults: 2 });
  });

  test.each([
    ["rows", 3_000, LETTERS],
    ["small rows", 2 * ROW_QUEUE_ROWS, "x"],
  ])("a small first result is the answer where the %s after it are too many to hold", async (_what, count, cell) => {
    const { execute } = await opened((sql) =>
      sql === CALL
        ? [...second, columns([["body", VAR_STRING]]), rows(Array(count).fill([cell])), endOfRows(true), ok()]
        : undefined,
    );

    const page = await pageOf(await execute(CALL));

    expect(page.rows).toEqual([["1"], ["2"]]);
    expect(page.sourceEnd).toEqual({ rowCount: 2, laterResults: 1 });
  });

  test("results that are small together are all answered", async () => {
    const { execute } = await opened((sql) => (sql === CALL ? [ok(3, true), ...second, ...second, ok()] : undefined));

    const answer = await execute(CALL);

    expect(answer.results.map(({ rowCount }) => rowCount)).toEqual([2, undefined]);
    expect((await pageOf(answer)).rows).toEqual([["1"], ["2"]]);
  });

  test("a large result after a statement that answers none is the answer", async () => {
    const { execute } = await opened((sql) => (sql === CALL ? [ok(3, true), ...big(3_000)] : undefined));

    expect((await pageOf(await execute(CALL), 1)).sourceEnd).toEqual({ rowCount: 3_000 });
  });
});

describe("a large result inside a transaction", () => {
  test("the state is the transaction's while the rows are read, and the close says the one after", async () => {
    const { server, execute, transaction } = await opened((sql) => (sql === BIG ? big(MANY) : small(sql)));
    await transaction("begin");

    const answer = await execute(BIG, { transaction: true });

    expect(answer.sessionState).toBe("in-transaction");
    expect((await pageOf(answer, 10)).sourceEnd).toEqual({ rowCount: MANY, sessionState: "in-transaction" });
    // The connection is free for the statement after it, and still the transaction's.
    expect((await pageOf(await execute(SMALL, { transaction: true }))).rows).toEqual([["7"]]);
    await transaction("commit");
    const last = server.statements.slice(-3);
    expect(last.map(({ sql }) => sql)).toEqual([BIG, SMALL, "COMMIT"]);
    expect(new Set(last.map(({ threadId }) => threadId)).size).toBe(1);
  });

  test("a procedure that ends the transaction after its large result says so as the result closes", async () => {
    const statement = "CALL settle()";
    const { execute, transaction } = await opened((sql, session) =>
      sql === statement
        ? (function* settle() {
            yield columns(FIELDS);
            yield* bigRows(3_000);
            yield endOfRows(true);
            session.inTransaction = false;
            yield ok();
          })()
        : small(sql),
    );
    await transaction("begin");

    const answer = await execute(statement, { transaction: true });

    expect(answer.sessionState).toBe("in-transaction");
    expect((await pageOf(answer, 10)).sourceEnd).toEqual({ rowCount: 3_000, sessionState: "not-in-transaction" });
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
  });

  test.each([
    { size: "small", count: 1 },
    { size: "large", count: 3_000 },
  ])(
    "a procedure that ends the transaction has ended it too where a document of its $size result cannot be read",
    async ({ count }) => {
      const statement = "CALL settle()";
      const { execute, transaction } = await opened((sql, session) =>
        sql === statement
          ? (function* settle() {
              yield columns([
                ["doc", JSON_TYPE],
                ["body", VAR_STRING],
              ]);
              yield rows(Array(count).fill(['{"n":', LETTERS]));
              yield endOfRows(true);
              session.inTransaction = false;
              yield ok();
            })()
          : undefined,
      );
      await transaction("begin");

      const error = await thrownBy(async () => pageOf(await execute(statement, { transaction: true })));

      expect(error.message).toContain("JSON");
      expect(await transaction("state")).toEqual({ sessionState: "not-in-transaction" });
    },
  );

  test("a statement whose rows outlive its transaction leaves the next transaction alone", async () => {
    const statement = "CALL settle()";
    const { server, execute, transaction } = await opened(
      (sql, session) =>
        sql === statement
          ? (function* settle() {
              yield columns(FIELDS);
              yield* bigRows(MANY);
              yield endOfRows(true);
              session.inTransaction = false;
              yield ok();
            })()
          : small(sql),
      {},
    );
    const timers = spyOn(globalThis, "setTimeout");
    cleanups.push(async () => timers.mockRestore());
    await transaction("begin");
    const expire = timers.mock.calls.find(([, ms]) => ms === MysqlSession.TX_TIMEOUT_MS)?.[0] as () => void;
    const answer = await execute(statement, { transaction: true });

    expire();
    expect(await transaction("begin")).toEqual({ sessionState: "in-transaction", stateReported: true });

    expect((await pageOf(answer, 10)).sourceEnd).toEqual({ rowCount: MANY, sessionState: "in-transaction" });
    // The five-minute timer rolls it back and closes the connection behind that: a second ROLLBACK may never be answered.
    await openOn(server, 1);
    expect(server.statements.filter(({ sql }) => sql === "ROLLBACK")).toHaveLength(1);
    expect((await pageOf(await execute(SMALL, { transaction: true }))).rows).toEqual([["7"]]);
    expect(await transaction("commit")).toEqual({ sessionState: "not-in-transaction" });
  });
});

describe("how long the server waits for a client that reads nothing", () => {
  const ASKED = "SHOW VARIABLES LIKE 'net_write_timeout'";
  const isBound = ({ sql }: { readonly sql: string }) => /^SET .*net_write_timeout/.test(sql);
  const bound = (seconds: number) => `SET SESSION net_write_timeout = ${seconds}`;
  /** A server whose own bound is `seconds`. */
  const waiting = (seconds: string) => (sql: string) =>
    sql === ASKED
      ? [
          columns([
            ["Variable_name", VAR_STRING],
            ["Value", VAR_STRING],
          ]),
          rows([["net_write_timeout", seconds]]),
          endOfRows(),
        ]
      : small(sql);

  test("is asked once, and each connection is told a plain number before its first statement", async () => {
    const { server, execute, transaction } = await opened(waiting("60"), { statementTimeoutMs: 300_500 });
    await transaction("begin");
    await execute(SMALL);
    await execute(SMALL);

    expect(server.sessions()).toBe(2);
    expect(server.statements.filter(({ sql }) => sql === ASKED)).toEqual([{ sql: ASKED, threadId: 1 }]);
    expect(server.statements.filter(isBound)).toEqual([
      { sql: bound(331), threadId: 1 },
      { sql: bound(331), threadId: 2 },
    ]);
    const first = server.statements.map(({ sql }) => sql).indexOf("BEGIN");
    expect(server.statements.findIndex(isBound)).toBeLessThan(first);
    expect(server.statements.find(({ threadId }) => threadId === 2)?.sql).toBe(bound(331));
  });

  test.each([
    ["waits long enough by itself", waiting("90")],
    ["does not say", small],
  ])("a server that %s is told nothing", async (_what, answerTo) => {
    // Studio's own default stands where the open names no timeout.
    const { server, execute, transaction } = await opened(answerTo, {});
    await transaction("begin");
    await execute(SMALL);

    expect(server.sessions()).toBe(2);
    expect(server.statements.filter(isBound)).toEqual([]);
  });

  test("a server that refuses to be told runs the statement all the same", async () => {
    const { server, execute, transaction } = await opened(
      (sql) => (isBound({ sql }) ? [failure(1227, "Access denied")] : waiting("89")(sql)),
      {},
    );
    await transaction("begin");

    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.statements.filter(isBound)).toEqual([
      { sql: bound(90), threadId: 1 },
      { sql: bound(90), threadId: 2 },
    ]);
  });
});
