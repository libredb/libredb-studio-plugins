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
import {
  BATCH_MAX_BYTES,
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
  ROW_QUEUE_ROWS,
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
import { openContext, recordingEgress } from "../helpers/open-context";
import {
  columns,
  endOfRows,
  failure,
  ok,
  rows,
  together,
  type WireAnswer,
  type WireColumn,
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

/** The served record on a session with a server that answers with `answerTo`. */
async function opened(
  answerTo: (sql: string, session: WireSession) => WireAnswer | undefined,
  context: Partial<Omit<OpenContext, "connection">> = { pool: ONE_CONNECTION },
) {
  const server = await wireServer(answerTo);
  cleanups.push(() => server.close());
  const provider = serve(defineProvider(manifest, mysqlProviderImpl(), MYSQL_FUNCTIONS));
  const { handle } = await provider.open(
    openContext(
      { host: "db.example.test", port: server.port, user: "reader", password: randomUUID(), database: "app" },
      context,
    ),
  );
  cleanups.push(() => provider.close(handle, callContext()));
  return {
    server,
    execute: (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
      provider.console.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext()),
    cancel: (runId: string) => provider.console.cancel?.(handle, { runId }, callContext()),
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
            yield columns([["body", type]], binary);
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

  test("a result that ends in what the driver held back while it waited keeps its last rows", async () => {
    // Each row counts 800 bytes for its cells and takes 104 on the wire: the queue is full after 328 of them, and the
    // driver has the others and the end by then.
    const names = Array.from({ length: 100 }, (_, index): WireColumn => [`c${index}`, VAR_STRING]);
    const cells = Array.from({ length: 400 }, (_, index) => [String(index), ...Array<string>(99).fill("")]);
    const { execute } = await opened((sql) =>
      sql === "SELECT * FROM wide" ? [columns(names), together(rows(cells), endOfRows())] : undefined,
    );

    const answer = await execute("SELECT * FROM wide");
    expect("rowCount" in (answer.results[0] as ResultSource)).toBe(false);
    const page = await pageOf(answer);

    expect(page.rows.map(([first]) => first)).toEqual(cells.map(([first]) => first));
    expect(page.sourceEnd).toEqual({ rowCount: 400 });
  });

  test("cells that hold nothing count too, in the first result and in the ones after it", async () => {
    const names = Array.from({ length: 1_000 }, (_, index): WireColumn => [`c${index}`, VAR_STRING]);
    const empties = rows(Array.from({ length: 100 }, () => Array<string>(1_000).fill("")));
    const { execute } = await opened((sql) => {
      if (sql === "SELECT * FROM empties") return [columns(names), empties, empties, empties, endOfRows()];
      if (sql !== "CALL empties()") return undefined;
      return [columns([["n", VAR_STRING]]), rows([["1"]]), endOfRows(true), columns(names), empties, endOfRows()];
    });

    const answer = await execute("SELECT * FROM empties");
    expect("rowCount" in (answer.results[0] as ResultSource)).toBe(false);
    expect((await pageOf(answer)).rows.length).toBe(300);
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
    // The one connection is let go and answers the next statement.
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(1);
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

  test("with a row larger than 64 MiB it says how to read a part of it, and the next statement gets another connection", async () => {
    const mebibyte = "x".repeat(1_048_576);
    const { server, execute } = await opened((sql) => {
      const size = /^SELECT body FROM files WHERE mib = (\d+)$/.exec(sql)?.[1];
      if (size === undefined) return small(sql);
      return [columns([["body", VAR_STRING]]), rows([["1"], [mebibyte.repeat(Number(size))]]), endOfRows()];
    });
    // A row of several packets, which this one is too.
    const page = await pageOf(await execute("SELECT body FROM files WHERE mib = 17"));
    expect(page.rows.map(([body]) => (body as string).length)).toEqual([1, 17 * 1_048_576]);

    const error = await thrownBy(async () => pageOf(await execute("SELECT body FROM files WHERE mib = 65")));

    expect(error.message).toBe(ROW_TOO_LARGE);
    expect(kindOf(error)).toBe("query");
    expect((await pageOf(await execute(SMALL))).rows).toEqual([["7"]]);
    expect(server.sessions()).toBe(2);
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

  test("a statement whose rows outlive its transaction leaves the next transaction alone", async () => {
    const statement = "CALL settle()";
    const { execute, transaction } = await opened(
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
