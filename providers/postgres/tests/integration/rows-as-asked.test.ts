/**
 * A result read from the server as Studio asks for it, over the real `pg` driver and a server that sends no faster than
 * it is read (tests/helpers/wire-server.ts): how much of a large result the driver takes, what a page that is full early
 * does to its statement, and what only the end of a large result tells.
 *
 * A result that ends within its first part is answered whole, which the package's other tests hold.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  type ConnectionFieldValues,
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
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import { Client } from "pg";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { POSTGRES_FUNCTIONS } from "../../src/overlay";
import { postgresProviderImpl } from "../../src/provider";
import { PostgresSession } from "../../src/session";
import { openContext, recordingEgress } from "../helpers/open-context";
import { FAR_END_HOST, type Leaf, tunnelTlsCertificates } from "../helpers/tls-material";
import {
  asksFor,
  columns,
  done,
  failure,
  message,
  notice,
  row,
  type WireAnswer,
  type WireServer,
  type WireSession,
  wireServer,
} from "../helpers/wire-server";

const INT4 = 23;
const TEXT = 25;
const BOOL = 16;
const TIMESTAMPTZ = 1184;
const TEXT_ARRAY = 1009;
const JSONB = 3802;

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
    await cleanup();
  }
});

type AnswerTo = (text: string, session: WireSession) => WireAnswer | undefined;

interface Opening {
  /** The connection's fields beside the server's address, for the port the server is on. */
  readonly connection?: (port: number) => ConnectionFieldValues;
  readonly context?: Partial<Omit<OpenContext, "connection">>;
  readonly leaf?: Leaf;
  /** What a session is greeted with instead of being let in, by its number. */
  readonly signIn?: (session: number) => Buffer | undefined;
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: envReader([], () => undefined),
    socketEgress: recordingEgress(),
  };
}

/** The served record on a session with a server that answers with `answerTo`. */
async function opened(answerTo: AnswerTo, { connection = () => ({}), context = {}, leaf, signIn }: Opening = {}) {
  const server = await wireServer(answerTo, leaf, signIn);
  cleanups.push(() => server.close());
  const provider = serve(defineProvider(manifest, postgresProviderImpl(), POSTGRES_FUNCTIONS));
  const { handle } = await provider.open(
    openContext(
      {
        host: "db.example.test",
        port: server.port,
        user: "reader",
        password: randomUUID(),
        database: "app",
        ...connection(server.port),
      },
      context,
    ),
  );
  cleanups.push(() => provider.close(handle, callContext()));
  return {
    server,
    provider,
    handle,
    execute: (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
      provider.console.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext()),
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

/** What `call` rejected with. */
async function thrownBy(call: () => Promise<unknown>): Promise<Error> {
  try {
    await call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the call did not fail");
}

/** Settles once `server` has sent all its client takes for now. */
async function quiet(server: WireServer): Promise<void> {
  let sent = -1;
  while (sent !== server.sent()) {
    sent = server.sent();
    // oxlint-disable-next-line no-await-in-loop -- each look waits for the network to have settled since the last.
    await Bun.sleep(40);
  }
}

const BIG = "SELECT id, body FROM big";
const BIG_COLUMNS = columns(["id", INT4], ["body", TEXT]);
const LETTERS = "x".repeat(1_000);

/** The rows `from` to `to` of `big`, of about a kilobyte each, a hundred in each part. */
function* bigRows(from: number, to: number): Generator<Buffer> {
  for (let first = from; first <= to; first += 100) {
    const length = Math.min(100, to - first + 1);
    yield Buffer.concat(Array.from({ length }, (_, index) => row(String(first + index), LETTERS)));
  }
}

/** The whole answer of `big` with `count` rows. */
function* big(count: number): Generator<Buffer> {
  yield BIG_COLUMNS;
  yield* bigRows(1, count);
  yield done(`SELECT ${count}`);
}

/** More rows than the network between the two holds: about 40 MB of them. */
const MANY = 40_000;

describe("a result too large for its first part", () => {
  test("the server keeps the rows nobody asked for yet, and the answer states no count", async () => {
    const { server, execute } = await opened((sql) => (sql === BIG ? big(MANY) : undefined));

    const answer = await execute(BIG);
    await quiet(server);

    // What a socket and the driver hold on their way; the rest waits in the server.
    expect(server.sent()).toBeLessThan((MANY * LETTERS.length) / 2);
    expect(answer.results.length).toBe(1);
    const source = answer.results[0] as ResultSource;
    expect(source.columns).toEqual([
      { name: "id", type: "integer" },
      { name: "body", type: "text" },
    ]);
    expect("rowCount" in source).toBe(false);

    const batch = await source.next({ maxRows: 100_000, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes });
    expect(batch.done).toBe(false);
    expect(batch.rows[0]).toEqual([1, LETTERS]);
    expect(await source.close()).toEqual({ rowCount: MANY });
  });

  test("the driver waits over TLS too", async () => {
    const { ca, far } = tunnelTlsCertificates();
    const { server, execute } = await opened((sql) => (sql === BIG ? big(MANY) : undefined), {
      leaf: far,
      connection: () => ({ host: FAR_END_HOST }),
      context: { tls: { mode: "verify-full", caCert: ca } },
    });

    const answer = await execute(BIG);
    await quiet(server);

    expect(server.sent()).toBeLessThan((MANY * LETTERS.length) / 2);
    expect((await pageOf(answer, 10)).sourceEnd).toEqual({ rowCount: MANY });
  });

  test("each row is read once and in its order", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? big(3_000) : undefined));

    const page = await pageOf(await execute(BIG));

    expect(page.rows.map(([id]) => id)).toEqual(Array.from({ length: 3_000 }, (_, index) => index + 1));
    expect(page.end).toBe("done");
    expect(page.sourceEnd).toEqual({ rowCount: 3_000 });
  });

  test("many small rows make the driver wait as few large ones do", async () => {
    const statement = "SELECT id FROM numbers";
    const numbers = 60 * ROW_QUEUE_ROWS;
    const block = Buffer.concat(Array.from({ length: 1_000 }, () => row("1")));
    const { server, execute } = await opened((sql) =>
      sql === statement
        ? [columns(["id", INT4]), ...Array.from({ length: numbers / 1_000 }, () => block), done(`SELECT ${numbers}`)]
        : undefined,
    );

    const answer = await execute(statement);
    expect("rowCount" in (answer.results[0] as ResultSource)).toBe(false);
    const page = await pageOf(answer, 25_000);

    expect(page.rows.length).toBe(25_000);
    expect(page.sourceEnd).toEqual({ rowCount: numbers });
    expect(server.sent()).toBeGreaterThan(numbers * 10);
  });

  test("a page that is full early reads its statement to the end, which has then done all it does", async () => {
    const statement = "INSERT INTO copies SELECT id, body FROM big RETURNING id, body";
    let written = 0;
    const { server, execute } = await opened((sql, session) => {
      if (sql !== statement) return undefined;
      return (function* writing() {
        yield BIG_COLUMNS;
        for (const part of bigRows(1, MANY)) {
          if (session.cancelled) return;
          written += 100;
          yield part;
        }
        yield done(`INSERT 0 ${MANY}`);
      })();
    });

    const answer = await execute(statement, { runId: "run-1" });
    expect(written).toBeLessThan(MANY);
    // It says so, and a host that needs the statement whole closes it after the rows it wants.
    expect(answer.results[0].runsWhole).toBe(true);
    const page = await pageOf(answer, 10);

    expect(page.rows.length).toBe(10);
    expect(page.end).toBe("row-limit");
    expect(written).toBe(MANY);
    expect(page.sourceEnd).toEqual({ rowCount: MANY });
    expect(server.texts.filter((sql) => sql.includes("cancel"))).toEqual([]);
    // The session is let go and answers its next statement.
    expect((await pageOf(await execute(BIG.replace("big", "none")))).rows).toEqual([]);
  });

  test("a notice that comes after the answer is told as the source closes, and none twice", async () => {
    const { execute } = await opened((sql) =>
      sql === BIG
        ? (function* noticing() {
            yield notice("before the rows");
            yield BIG_COLUMNS;
            yield* bigRows(1, MANY);
            yield notice("after the rows");
            yield done(`SELECT ${MANY}`);
          })()
        : undefined,
    );

    const answer = await execute(BIG);
    const page = await pageOf(answer, 10);

    expect(answer.warnings).toEqual([{ message: "before the rows", code: "00000", severity: "NOTICE" }]);
    expect(page.sourceEnd).toEqual({
      rowCount: MANY,
      warnings: [{ message: "after the rows", code: "00000", severity: "NOTICE" }],
    });
  });

  test("a statement keeps its run id until its source is closed, so a cancel reaches it between two pulls", async () => {
    const { provider, handle, execute } = await opened((sql, session) =>
      sql === BIG
        ? (function* endless() {
            yield BIG_COLUMNS;
            for (let from = 1; !session.cancelled; from += 100) yield* bigRows(from, from + 99);
            yield failure("57014", "canceling statement due to user request");
          })()
        : undefined,
    );
    const cancel = async () => provider.console.cancel?.(handle, { runId: "run-1" }, callContext());

    const answer = await execute(BIG, { runId: "run-1" });
    expect(await cancel()).toEqual({ cancelled: true });
    const error = await thrownBy(() => pageOf(answer));

    expect(error.message).toBe("Query was cancelled");
    expect(await cancel()).toEqual({ cancelled: false });
  });
});

describe("a server that asks for a sign-in the driver does not know, after the first session", () => {
  const signIn = (session: number) => (session === 0 ? undefined : asksFor(13));
  const SLOW = "SELECT n FROM slow";

  test("fails the statement that opened a session, and the other session's statement goes on", async () => {
    const { promise: failed, resolve: go } = Promise.withResolvers<void>();
    const { execute } = await opened(
      (sql) =>
        sql === SLOW
          ? (async function* () {
              await failed;
              yield columns(["n", INT4]);
              yield row("1");
              yield done("SELECT 1");
            })()
          : undefined,
      { signIn },
    );
    const first = execute(SLOW);

    const error = await thrownBy(() => execute("SELECT 2"));
    go();

    expect(Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "connection" });
    expect(error.message).toContain("The server asked for a sign-in that the driver does not know");
    expect((await pageOf(await first)).rows).toEqual([[1]]);
  });

  test("leaves a cancel to the protocol's own request", async () => {
    const { server, execute, provider, handle } = await opened(
      (sql, session) =>
        sql === SLOW
          ? (async function* () {
              // oxlint-disable-next-line no-await-in-loop -- each look waits for the cancel.
              while (!session.cancelled) await Bun.sleep(5);
              yield failure("57014", "canceling statement due to user request");
            })()
          : undefined,
      { signIn },
    );
    const running = thrownBy(() => execute(SLOW, { runId: "run-1" }));
    // oxlint-disable-next-line no-await-in-loop -- each look waits for the statement to be sent.
    while (!server.texts.includes(SLOW)) await Bun.sleep(5);

    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect((await running).message).toBe("Query was cancelled");
  });
});

describe("a row that is large by itself", () => {
  const FILES = "SELECT id, body FROM files";
  const MIB = 1_048_576;

  /** The row `id` with `mib` MiB of text, as the network takes it: a part at a time. */
  function* file(id: string, mib: number): Generator<Buffer> {
    const whole = row(id, "x".repeat(mib * MIB));
    for (let at = 0; at < whole.length; at += 65_536) yield whole.subarray(at, at + 65_536);
  }

  /** What a host pulls, one that reads the size of a row still to come where `readsNextRowBytes`. */
  const pullOf = (readsNextRowBytes?: true): BatchLimit => ({
    maxRows: 100,
    maxBytes: BATCH_MAX_BYTES,
    measure: encodedRowBytes,
    ...(readsNextRowBytes && { readsNextRowBytes }),
  });

  test("its size is said before it is read, and it is read once it is asked for", async () => {
    const { server, execute } = await opened((sql) =>
      sql === FILES
        ? (function* filing() {
            yield BIG_COLUMNS;
            yield* file("1", 40);
            yield row("2", "small");
            yield done("SELECT 2");
          })()
        : undefined,
    );

    const source = (await execute(FILES)).results[0] as ResultSource;
    const { nextRowBytes, ...batch } = await source.next(pullOf(true));
    await quiet(server);

    expect(batch).toEqual({ rows: [], done: false });
    expect(nextRowBytes).toBeGreaterThan(40 * MIB);
    expect(nextRowBytes).toBeLessThan(40 * MIB + 100);
    // Most of the row waits in the server.
    expect(server.sent()).toBeLessThan(20 * MIB);

    expect(await source.next(pullOf(true))).toEqual({ rows: [[1, "x".repeat(40 * MIB)]], done: false });
    expect(await restOf(source, pullOf(true))).toEqual([[2, "small"]]);
    expect(await source.close()).toEqual({ rowCount: 2 });
  });

  test("a host that does not read its size is answered the row", async () => {
    const { execute } = await opened((sql) =>
      sql === FILES ? [BIG_COLUMNS, row("1", "a"), ...file("2", 3), done("SELECT 2")] : undefined,
    );
    const source = (await execute(FILES)).results[0] as ResultSource;

    expect(await source.next(pullOf())).toEqual({ rows: [[1, "a"]], done: false });
    expect((await source.next(pullOf())).rows).toEqual([[2, "x".repeat(3 * MIB)]]);
    await source.close();
  });

  test("one larger than 64 MiB that is asked for is refused once its statement ran to its end, inside its transaction", async () => {
    const { server, provider, handle, execute } = await opened((sql) =>
      sql === FILES ? [BIG_COLUMNS, ...file("1", 72), ...bigRows(2, 5_000), done("SELECT 5000")] : undefined,
    );
    const transaction = (action: "begin" | "commit") =>
      provider.console.transaction?.(handle, { action }, callContext());
    await transaction("begin");
    const before = server.sessions();
    const source = (await execute(FILES, { transaction: true })).results[0] as ResultSource;
    const memory = spyOn(Buffer, "allocUnsafeSlow");
    cleanups.push(async () => memory.mockRestore());

    const error = await thrownBy(() => source.next(pullOf()));

    expect(error.message).toBe(
      "The statement ran, but one row of its result is larger than 64 MiB and cannot be read here. Read a part of its largest value, for example with substring(), or its size with octet_length().",
    );
    // The rows after it are small, and nothing was taken for the large one.
    expect(Math.max(...memory.mock.calls.map(([bytes]) => bytes))).toBeLessThan(MIB);
    expect(await source.close()).toMatchObject({ rowCount: 5_000, sessionState: "in-transaction" });
    expect((await execute("DELETE FROM t", { transaction: true })).sessionState).toBe("in-transaction");
    expect(await transaction("commit")).toEqual({ sessionState: "not-in-transaction" });
    expect(server.sessions()).toBe(before);
  });

  test("after one larger than 64 MiB its statement fails: that is what is told", async () => {
    const { execute } = await opened((sql) =>
      sql === FILES ? [BIG_COLUMNS, ...file("1", 72), failure("22012", "division by zero")] : undefined,
    );

    expect((await thrownBy(async () => pageOf(await execute(FILES)))).message).toBe("division by zero");
  });

  test("one larger than 64 MiB in a read of the session's own ends its connection", async () => {
    const { provider, handle } = await opened((sql) =>
      sql.includes("pg_namespace") ? [columns(["name", TEXT]), ...file("app", 72), done("SELECT 1")] : undefined,
    );

    const error = await thrownBy(async () => provider.objects?.tree?.(handle, { action: "containers" }, callContext()));

    expect(error.message).toStartWith("The server sent a message larger than 64 MiB");
  });

  test("one that nobody will see is passed over, whatever its size, and its statement runs to its end", async () => {
    const { execute } = await opened((sql) =>
      sql === FILES
        ? (function* filing() {
            yield BIG_COLUMNS;
            yield* bigRows(1, 3_000);
            yield* file("3001", 72);
            yield* bigRows(3_002, 3_100);
            yield done("SELECT 3100");
          })()
        : undefined,
    );

    const page = await pageOf(await execute(FILES), 10);

    expect(page.rows.length).toBe(10);
    expect(page.sourceEnd).toEqual({ rowCount: 3_100 });
  });

  test.each([40, 72])("one of %d MiB that was said and is not asked for is passed over too", async (mib) => {
    const { server, execute } = await opened((sql) =>
      sql === FILES ? [BIG_COLUMNS, row("1", "a"), ...file("2", mib), row("3", "c"), done("SELECT 3")] : undefined,
    );

    const source = (await execute(FILES)).results[0] as ResultSource;
    expect(await source.next(pullOf(true))).toMatchObject({ rows: [[1, "a"]], done: false });
    const memory = spyOn(Buffer, "allocUnsafeSlow");
    cleanups.push(async () => memory.mockRestore());
    expect(await source.close()).toEqual({ rowCount: 3 });

    expect(server.sent()).toBeGreaterThan(mib * MIB);
    expect(memory).not.toHaveBeenCalled();
  });

  test.each([3, 72])("one of %d MiB is counted where no other row of its result was read", async (mib) => {
    const { execute } = await opened((sql) =>
      sql === FILES ? [BIG_COLUMNS, ...file("1", mib), row("2", "b"), done("SELECT 2")] : undefined,
    );
    const source = (await execute(FILES)).results[0] as ResultSource;

    expect(await source.close()).toEqual({ rowCount: 2 });
  });

  test("one of a later result is counted with it, and lets go of the rows held beside the first", async () => {
    const statement = `SELECT n FROM small; ${FILES}; SELECT n FROM small`;
    const small = [columns(["n", INT4]), row("7"), done("SELECT 1")];
    const { execute } = await opened((sql) =>
      sql === statement ? [...small, BIG_COLUMNS, ...file("1", 72), done("SELECT 1"), ...small] : undefined,
    );

    const answer = await execute(statement);
    const page = await pageOf(answer);

    expect(answer.results.length).toBe(1);
    expect(page.rows).toEqual([[7]]);
    expect(page.sourceEnd).toEqual({ rowCount: 1, laterResults: 2 });
  });

  test("the statement after one that was given up in time reads its own", async () => {
    const goOn = Promise.withResolvers<void>();
    const { execute } = await opened(
      (sql) => {
        if (sql === BIG)
          return (async function* stalling() {
            yield BIG_COLUMNS;
            await goOn.promise;
            yield* file("1", 72);
            yield done("SELECT 1");
          })();
        return sql === FILES ? [BIG_COLUMNS, ...file("2", 3), done("SELECT 1")] : undefined;
      },
      {
        connection: (port) => ({
          connectionString: `postgresql://reader@db.example.test:${port}/app?query_timeout=2000`,
        }),
        context: { pool: { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 } },
      },
    );

    expect((await thrownBy(() => execute(BIG))).message).toContain("Query read timeout");
    const next = execute(FILES);
    goOn.resolve();

    expect((await pageOf(await next)).rows).toEqual([[2, "x".repeat(3 * MIB)]]);
  });
});

describe("a large result that fails", () => {
  /** `rows` rows of `big` and then a division by zero, its place the first letter of `FROM`. */
  function* failing(rows: number): Generator<Buffer> {
    yield BIG_COLUMNS;
    yield* bigRows(1, rows);
    yield failure("22012", "division by zero", BIG.indexOf("FROM") + 1);
  }

  test("a failure after the first rows is the statement's own, told once, and the session goes on", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? failing(3_000) : undefined));
    const answer = await execute(BIG);

    const error = await thrownBy(() => pageOf(answer));

    expect(error).not.toBeInstanceOf(AggregateError);
    expect(error.message).toBe("division by zero");
    expect(Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value).toBeDefined();
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([]);
  });

  test("a failure while the rest is read to nobody fails the page", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? failing(MANY) : undefined));
    const answer = await execute(BIG);

    expect((await thrownBy(() => pageOf(answer, 10))).message).toBe("division by zero");
  });

  test.each([
    ["before its first row", 0],
    ["after its first rows", 3_000],
  ] as const)(
    "a text that fails inside its own transaction %s is rolled back at the end of its scope",
    async (_when, rows) => {
      const statement = `BEGIN; ${BIG}`;
      const { server, provider, handle, execute } = await opened((sql, session) =>
        sql === statement
          ? (async function* aborting() {
              yield done("BEGIN");
              yield* failing(rows);
              session.status = "E";
              // PostgreSQL sends an error at once and says that the transaction failed once it cleaned up.
              await Bun.sleep(20);
            })()
          : undefined,
      );

      await thrownBy(async () => pageOf(await execute(statement, { scope: "scope-1" })));
      const ended = await provider.console.endScope?.(handle, { scope: "scope-1" }, callContext());

      expect(ended).toEqual({ openTransaction: "rolled-back" });
      expect(server.texts.slice(server.texts.indexOf(statement))).toEqual([statement, "ROLLBACK"]);
    },
  );

  test("a connection keeps nothing of the failures it has seen", async () => {
    const { execute } = await opened((sql) => (sql === BIG ? failing(0) : undefined), {
      context: { pool: { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 } },
    });
    const query = spyOn(Client.prototype, "query");
    cleanups.push(async () => query.mockRestore());
    const listeners = () => {
      const { connection } = query.mock.contexts.at(-1) as unknown as Client;
      return connection.eventNames().map((name) => [name, connection.listenerCount(name)]);
    };

    await thrownBy(() => execute(BIG));
    const afterOne = listeners();
    for (let failures = 1; failures < 5; failures += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one connection, one statement at a time.
      await thrownBy(() => execute(BIG));
    }

    expect(listeners()).toEqual(afterOne);
  });

  test("a connection that ends while its rows are read fails the page as a lost connection", async () => {
    const { execute } = await opened((sql, session) =>
      sql === BIG
        ? (function* dropping() {
            yield BIG_COLUMNS;
            yield* bigRows(1, 3_000);
            session.drop();
          })()
        : undefined,
    );
    const answer = await execute(BIG);

    expect((await thrownBy(() => pageOf(answer))).message).toContain("Connection terminated unexpectedly");
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([]);
  });

  test("a failure that ends its session is told once it has, so the next statement gets another session", async () => {
    const statement = "SELECT pg_terminate_backend(pg_backend_pid())";
    const { server, execute } = await opened((sql, session) =>
      sql === statement
        ? (async function* terminated() {
            yield failure("57P01", "terminating connection due to administrator command");
            // The socket closes after the words, not with them.
            await Bun.sleep(50);
            session.drop();
          })()
        : undefined,
    );
    await execute("SELECT 1");
    const before = server.sessions();

    expect((await thrownBy(() => execute(statement))).message).toContain("terminating connection");
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([]);
    expect(server.sessions()).toBe(before + 1);
  });

  test("a driver that gives a statement up in time leaves its connection fit for the next one", async () => {
    let goOn = () => {};
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const { server, execute } = await opened(
      (sql) =>
        sql === BIG
          ? (async function* stalling() {
              yield BIG_COLUMNS;
              yield* bigRows(1, 100);
              await gate;
              yield* bigRows(101, 3_000);
              yield done("SELECT 3000");
            })()
          : undefined,
      {
        connection: (port) => ({
          connectionString: `postgresql://reader@db.example.test:${port}/app?query_timeout=200`,
        }),
        context: { pool: { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 } },
      },
    );
    const sessions = server.sessions();

    expect((await thrownBy(() => execute(BIG))).message).toContain("Query read timeout");
    goOn();

    // The rows still come to nobody, and the connection's next statement follows them.
    await Bun.sleep(50);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([]);
    expect(server.sessions()).toBe(sessions);
  });
});

describe("a text of several statements", () => {
  const SMALL = [columns(["n", INT4]), row("7"), done("SELECT 1")];

  /** The answer of the server to a text whose statements it answers with `parts`, one after the other. */
  function* several(...parts: readonly Iterable<Buffer>[]): Generator<Buffer> {
    for (const part of parts) yield* part;
  }

  test("a large first result is the answer, and its close counts the results after it", async () => {
    const statement = `${BIG}; SELECT n FROM small; SELECT n FROM small`;
    const { execute } = await opened((sql) => (sql === statement ? several(big(MANY), SMALL, SMALL) : undefined));

    const answer = await execute(statement);
    const page = await pageOf(answer, 10);

    expect(answer.results.length).toBe(1);
    expect(page.rows[9]).toEqual([10, LETTERS]);
    expect(page.sourceEnd).toEqual({ rowCount: MANY, laterResults: 2 });
  });

  test.each([
    ["with a row", SMALL, [[7]], 1],
    ["without one", [columns(["n", INT4]), done("SELECT 0")], [], 0],
  ] as const)(
    "a first result %s is the answer before a large one, whose rows nobody holds",
    async (_with, first, rows, rowCount) => {
      const statement = `SELECT n FROM small; ${BIG}`;
      const { execute } = await opened((sql) => (sql === statement ? several(first, big(MANY)) : undefined));

      const answer = await execute(statement);
      const page = await pageOf(answer);

      expect(answer.results.length).toBe(1);
      expect(page.rows).toEqual(rows as unknown as Page["rows"]);
      expect(page.sourceEnd).toEqual({ rowCount, laterResults: 1 });
    },
  );

  test("a statement that answers no column is no result, whatever comes after it", async () => {
    const statement = `SET search_path = app; ${BIG}`;
    const { execute } = await opened((sql) => (sql === statement ? several([done("SET")], big(3_000)) : undefined));

    const page = await pageOf(await execute(statement));

    expect(page.rows.length).toBe(3_000);
    expect(page.sourceEnd).toEqual({ rowCount: 3_000 });
  });

  test("many rows without a cell are counted, and none is held", async () => {
    const statement = "SELECT FROM big";
    const none = Buffer.concat(Array.from({ length: 1_000 }, () => row()));
    const { execute } = await opened((sql) =>
      sql === statement
        ? several(
            [columns()],
            Array.from({ length: 50 }, () => none),
            [done("SELECT 50000")],
          )
        : undefined,
    );

    const answer = await execute(statement);

    expect(answer.results.map(({ columns: of, rowCount }) => ({ of, rowCount }))).toEqual([
      { of: [], rowCount: 50_000 },
    ]);
    expect((await pageOf(answer)).rows).toEqual([]);
  });

  test("a COPY to the client is refused with its own words whatever the size of its rows, and its transaction goes on", async () => {
    const statement = "COPY files TO STDOUT";
    const copied = [
      message("H", Buffer.from([0, 0, 1, 0, 0])),
      message("d", Buffer.alloc(72 * 1_048_576)),
      message("c"),
      done("COPY 1"),
    ];
    const { provider, handle, execute } = await opened((sql) => (sql === statement ? copied : undefined));
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const error = await thrownBy(() => execute(statement, { transaction: true }));

    expect(error.message).toMatch(/^COPY \.\.\. TO STDOUT ran/);
    expect((await execute("SELECT 1", { transaction: true })).sessionState).toBe("in-transaction");
  });

  test("a COPY to the client after a large result is refused as the result closes", async () => {
    const statement = `${BIG}; COPY small TO STDOUT`;
    const copied = [
      message("H", Buffer.from([0, 0, 1, 0, 0])),
      message("d", Buffer.from("7\n")),
      message("c"),
      done("COPY 1"),
    ];
    const { execute } = await opened((sql) => (sql === statement ? several(big(MANY), copied) : undefined));
    const answer = await execute(statement);

    expect((await thrownBy(() => pageOf(answer, 10))).message).toMatch(/^COPY \.\.\. TO STDOUT ran/);
  });
});

describe("the values of a large result", () => {
  test("each JSON document's text is its own row's, past the rows without one", async () => {
    const statement = "SELECT id, doc FROM docs";
    // About 3 MB of them: the rest of a smaller answer can come with its first part, which is then the whole of it.
    const count = 4_000;
    const lettersOf = (id: number) => "ş".repeat(400 + (id % 60));
    const docOf = (id: number): string | null => {
      if (id % 7 === 0) return null;
      return id % 5 === 0 ? `{"n": ${id}}` : `{"n": 9007199254740993, "id": ${id}, "s": "${lettersOf(id)}"}`;
    };
    const { execute } = await opened((sql) =>
      sql === statement
        ? [
            columns(["id", INT4], ["doc", JSONB]),
            ...Array.from({ length: count }, (_, index) => row(String(index + 1), docOf(index + 1))),
            done(`SELECT ${count}`),
          ]
        : undefined,
    );
    const textsOf = (rows: number) =>
      Array.from({ length: rows }, (_, index) => ({ row: index, column: 1, text: docOf(index + 1) })).filter(
        ({ text }) => text !== null && text.includes("9007199254740993"),
      );

    const whole = await execute(statement);
    const page = await pageOf(whole);
    expect("rowCount" in (whole.results[0] as ResultSource)).toBe(false);
    expect(page.rows[0]).toEqual([1, { n: "9007199254740993", id: 1, s: lettersOf(1) }]);
    expect([...(whole.results[0]?.jsonTexts ?? [])]).toEqual(textsOf(count) as never);

    const part = await execute(statement);
    await pageOf(part, 100);
    // Studio reads as far as its page; what the source had read beyond it is not wrong either.
    const listed = [...(part.results[0]?.jsonTexts ?? [])];
    expect(listed.slice(0, textsOf(100).length)).toEqual(textsOf(100) as never);
  });

  test("the instants of a column that can hold microseconds are all written with six digits", async () => {
    const statement = "SELECT at, at_ms, body FROM events";
    const count = 3_000;
    const { execute } = await opened((sql) =>
      sql === statement
        ? [
            columns(["at", TIMESTAMPTZ], ["at_ms", TIMESTAMPTZ, 3], ["body", TEXT]),
            ...Array.from({ length: count }, (_, index) =>
              // Only the last row, which no first page sees, has microseconds.
              row(
                index === count - 1 ? "2026-01-02 03:04:05.678901+00" : "2026-01-02 03:04:05.67+00",
                "2026-01-02 03:04:05.67+00",
                LETTERS,
              ),
            ),
            done(`SELECT ${count}`),
          ]
        : undefined,
    );

    const { rows } = await pageOf(await execute(statement));

    const plain = new Date("2026-01-02T03:04:05.670Z");
    expect(rows[0]?.slice(0, 2)).toEqual(["2026-01-02T03:04:05.670000Z", plain]);
    expect(rows.at(-1)?.slice(0, 2)).toEqual(["2026-01-02T03:04:05.678901Z", plain]);
  });
});

describe("the documents and lists of a large result", () => {
  const DOCS = "SELECT id, doc FROM docs";

  test("they are read as their rows are asked for, a part at a time", async () => {
    const count = 4_000;
    const { execute } = await opened((sql) =>
      sql === DOCS
        ? [
            columns(["id", INT4], ["doc", JSONB]),
            ...Array.from({ length: count }, (_, id) => row(String(id), `{"letters": "${LETTERS}"}`)),
            done(`SELECT ${count}`),
          ]
        : undefined,
    );
    const parse = spyOn(JSON, "parse");
    cleanups.push(async () => parse.mockRestore());
    const parsed = () => parse.mock.calls.filter(([text]) => text.startsWith('{"letters"')).length;

    const source = (await execute(DOCS)).results[0] as ResultSource;
    expect(parsed()).toBe(0);

    const { rows } = await source.next(PULL);
    expect(rows[1]).toEqual([1, { letters: LETTERS }]);
    expect(parsed()).toBe(rows.length);
    expect(rows.length * LETTERS.length).toBeLessThanOrEqual(ROW_QUEUE_BYTES);

    expect(await source.close()).toEqual({ rowCount: count });
    expect(parsed()).toBe(rows.length);
  });

  test("a first result that takes as much as the queue holds is read as it is asked for, though its end came with it", async () => {
    const { execute } = await opened((sql) =>
      sql === BIG ? [Buffer.concat([BIG_COLUMNS, row("1", "x".repeat(ROW_QUEUE_BYTES)), done("SELECT 1")])] : undefined,
    );

    const source = (await execute(BIG)).results[0] as ResultSource;

    expect("rowCount" in source).toBe(false);
    expect((await source.next(PULL)).rows).toEqual([[1, "x".repeat(ROW_QUEUE_BYTES)]]);
    expect(await source.close()).toEqual({ rowCount: 1 });
  });

  test("a first result of as many rows as the queue holds is read that way too, and one of a row less is whole", async () => {
    const numbers = "SELECT n FROM numbers";
    const { execute } = await opened((sql) => {
      const count = Number(sql.split(" LIMIT ")[1] ?? 0);
      const rows = Array.from({ length: count }, (_, n) => row(String(n)));
      return count > 0 ? [Buffer.concat([columns(["n", INT4]), ...rows, done(`SELECT ${count}`)])] : undefined;
    });

    const large = await execute(`${numbers} LIMIT ${ROW_QUEUE_ROWS}`);
    expect("rowCount" in (large.results[0] as ResultSource)).toBe(false);
    expect((await pageOf(large)).rows).toHaveLength(ROW_QUEUE_ROWS);
    const small = await execute(`${numbers} LIMIT ${ROW_QUEUE_ROWS - 1}`);
    expect((small.results[0] as ResultSource).rowCount).toBe(ROW_QUEUE_ROWS - 1);
  });

  test("those of a row with very many parts stay the server's text, and the result says so", async () => {
    const statement = "SELECT id, doc, tags, body FROM docs";
    const manyObjects = `[${Array(500_000).fill('{"34":1}').join(",")}]`;
    const manyItems = `{${Array(300_000).fill("item").join(",")}}`;
    const { execute } = await opened((sql) =>
      sql === statement
        ? [
            columns(["id", INT4], ["doc", JSONB], ["tags", TEXT_ARRAY], ["body", TEXT]),
            row("1", '{"n": 9007199254740993}', "{a,b}", "[1]"),
            row("2", manyObjects, "{a,b}", "[2]"),
            row("3", '{"n": 9007199254740993}', manyItems, "[3]"),
            row("4", null, manyItems, null),
            row("5", '{"n": 9007199254740995}', null, "[5]"),
            done("SELECT 5"),
          ]
        : undefined,
    );

    const answer = await execute(statement);
    const { rows, sourceEnd } = await pageOf(answer);

    expect(rows).toEqual([
      [1, { n: "9007199254740993" }, ["a", "b"], "[1]"],
      [2, manyObjects, "{a,b}", "[2]"],
      [3, '{"n": 9007199254740993}', manyItems, "[3]"],
      [4, null, manyItems, null],
      [5, { n: "9007199254740995" }, null, "[5]"],
    ]);
    expect(sourceEnd).toEqual({ rowCount: 5, warnings: [staysTextWarning(["doc", "tags"])] });
    // A cell that is the server's text already needs none beside it.
    expect([...(answer.results[0]?.jsonTexts ?? [])]).toEqual([
      { row: 0, column: 1, text: '{"n": 9007199254740993}' },
      { row: 4, column: 1, text: '{"n": 9007199254740995}' },
    ]);
  });

  test("the result names their columns as it shows them, each once and in their order", async () => {
    const statement = 'SELECT doc AS doc, doc AS doc, 1 AS "doc (2)", doc AS last FROM docs';
    const many = `[${Array(ROW_MAX_PARTS + 1)
      .fill("[1]")
      .join(", ")}]`;
    const { execute } = await opened((sql) =>
      sql === statement
        ? [
            columns(["doc", JSONB], ["doc", JSONB], ["doc (2)", INT4], ["last", JSONB]),
            row("1", many, "1", null),
            row(many, "2", "2", null),
            done("SELECT 2"),
          ]
        : undefined,
    );

    const answer = await execute(statement);

    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual(["doc", "doc (3)", "doc (2)", "last"]);
    expect((await pageOf(answer)).sourceEnd).toEqual({ rowCount: 2, warnings: [staysTextWarning(["doc", "doc (3)"])] });
  });

  test("a large one of few parts is read, and a text of very many is none of them", async () => {
    const statement = "SELECT doc, body FROM docs";
    const letters = "x".repeat(2 * BATCH_MAX_BYTES);
    const commas = ",".repeat(2 * BATCH_MAX_BYTES);
    const { execute } = await opened((sql) =>
      sql === statement
        ? [columns(["doc", JSONB], ["body", TEXT]), row(`{"s": "${letters}"}`, commas), done("SELECT 1")]
        : undefined,
    );

    const { rows, sourceEnd } = await pageOf(await execute(statement));

    expect(rows).toEqual([[{ s: letters }, commas]]);
    expect(sourceEnd).toEqual({ rowCount: 1 });
  });

  test.each([
    { size: "small", rows: 1 },
    { size: "large", rows: 2_000 },
  ])("one that is no JSON fails its $size result, and the session goes on", async ({ rows: count }) => {
    const { server, execute } = await opened((sql) =>
      sql === DOCS
        ? [
            columns(["id", INT4], ["doc", JSONB], ["body", TEXT]),
            ...Array.from({ length: count }, (_, id) => row(String(id), '{"n":', LETTERS)),
            done(`SELECT ${count}`),
          ]
        : undefined,
    );
    await execute("SELECT 1");
    const before = server.sessions();

    const error = await thrownBy(async () => pageOf(await execute(DOCS)));
    expect(error.message).toContain("JSON");
    expect(Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "database" });

    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([]);
    expect(server.sessions()).toBe(before);
  });
});

test("the reads that rules add to a command are each read by their own columns", async () => {
  const statement = "UPDATE t SET n = 1 RETURNING n";
  const { execute } = await opened((sql) =>
    sql === statement
      ? [columns(["n", INT4]), row("7"), columns(["doc", JSONB]), row('{"a": 1}'), done("UPDATE 1")]
      : undefined,
  );

  const answer = await execute(statement);

  expect(answer.results.map(({ columns: of }) => of.map(({ name }) => name))).toEqual([["doc"]]);
  expect((await pageOf(answer)).rows).toEqual([[7], [{ a: 1 }]]);
});

describe("a large result inside a transaction", () => {
  test("the state is the transaction's while the rows are read, and the close says the one after", async () => {
    const { provider, handle, execute } = await opened((sql) => (sql === BIG ? big(MANY) : undefined));
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const answer = await execute(BIG, { transaction: true });
    const page = await pageOf(answer, 10);

    expect(answer.sessionState).toBe("in-transaction");
    expect(page.sourceEnd).toEqual({ rowCount: MANY, sessionState: "in-transaction" });
    expect(await provider.console.transaction?.(handle, { action: "commit" }, callContext())).toEqual({
      sessionState: "not-in-transaction",
    });
  });

  test("a text that ends the transaction after its large result says so as the result closes", async () => {
    const statement = `${BIG}; COMMIT`;
    const { provider, handle, execute } = await opened((sql, session) =>
      sql === statement
        ? (function* committing() {
            yield* big(MANY);
            session.status = "I";
            yield done("COMMIT");
          })()
        : undefined,
    );
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const answer = await execute(statement, { transaction: true });
    const page = await pageOf(answer, 10);

    expect(answer.sessionState).toBe("in-transaction");
    expect(page.sourceEnd).toEqual({ rowCount: MANY, sessionState: "not-in-transaction" });
    expect(await provider.console.transaction?.(handle, { action: "state" }, callContext())).toEqual({
      sessionState: "not-in-transaction",
    });
  });

  test("a statement whose rows outlive its transaction leaves the next transaction alone", async () => {
    const begun = Promise.withResolvers<void>();
    let holdsBegin = false;
    const { server, provider, handle, execute } = await opened((sql, session) => {
      if (sql === BIG) return big(MANY);
      if (sql !== "BEGIN" || !holdsBegin) return undefined;
      return (async function* late() {
        await begun.promise;
        session.status = "T";
        yield done("BEGIN");
      })();
    });
    const transaction = async (action: "begin" | "state" | "commit") =>
      provider.console.transaction?.(handle, { action }, callContext());
    const limit = PostgresSession.TX_TIMEOUT_MS;
    Reflect.set(PostgresSession, "TX_TIMEOUT_MS", 20);
    await transaction("begin").finally(() => Reflect.set(PostgresSession, "TX_TIMEOUT_MS", limit));
    const answer = await execute(BIG, { transaction: true });
    // oxlint-disable-next-line no-await-in-loop -- a poll: the session lets go of the transaction once its time is up.
    while ((await transaction("state"))?.sessionState !== "not-in-transaction") await Bun.sleep(5);

    holdsBegin = true;
    const earlier = server.texts.length;
    const next = transaction("begin");
    // oxlint-disable-next-line no-await-in-loop -- a poll: the next transaction's BEGIN is on its way.
    while (!server.texts.slice(earlier).includes("BEGIN")) await Bun.sleep(5);
    await pageOf(answer, 10);
    begun.resolve();

    expect(await next).toMatchObject({ sessionState: "in-transaction" });
    expect((await execute("DELETE FROM t", { transaction: true })).sessionState).toBe("in-transaction");
    expect(await transaction("commit")).toEqual({ sessionState: "not-in-transaction" });
  });
});

describe("the agent's read of a large result", () => {
  const AGENT: OpenContext["policy"] = {
    readOnly: true,
    sendsStatements: true,
    allowExternalFileAccess: false,
    refuseWrites: false,
    managed: false,
    literalSeedFile: false,
  };
  const LEAST_PRIVILEGE = [
    columns(
      ["is_superuser", BOOL],
      ["reads_server_files", BOOL],
      ["writes_server_files", BOOL],
      ["executes_programs", BOOL],
      ["has_external_tables", BOOL],
    ),
    row("f", "f", "f", "f", "f"),
    done("SELECT 1"),
  ];
  const agentOn = (answer: () => WireAnswer) =>
    opened(
      (sql) => {
        if (sql.includes("AS executes_programs")) return LEAST_PRIVILEGE;
        return sql === BIG ? answer() : undefined;
      },
      { context: { policy: AGENT } },
    );
  const budget = (maxRows: number, maxBytes: number) => ({ readOnly: { budget: { maxRows, maxBytes } } });

  test("one over its rows is refused with the rows the statement has", async () => {
    const { execute } = await agentOn(() => big(MANY));

    const error = await thrownBy(() => execute(BIG, budget(100, 100_000_000)));

    expect(error.message).toBe(`Read-only execution exceeded the row budget: ${MANY} rows > 100 allowed`);
  });

  test("one over its bytes is refused with the bytes its rows take", async () => {
    const { execute } = await agentOn(() => big(MANY));
    const rows = Array.from({ length: MANY }, (_, index) => ({ id: index + 1, body: LETTERS }));

    const error = await thrownBy(() => execute(BIG, budget(100_000, 1_000_000)));

    expect(error.message).toBe(
      `Read-only execution exceeded the byte budget: ${Buffer.byteLength(JSON.stringify(rows))} bytes > 1000000 allowed`,
    );
  });

  test.each([
    [3_000, 0],
    [5_000, 2],
  ])("two of %d rows of a kilobyte leave %d connections to be opened anew", async (rows, opens) => {
    const { server, execute } = await agentOn(() => big(rows));
    await execute("SELECT 1", budget(1, 1_000));
    const before = server.sessions();

    await thrownBy(() => execute(BIG, budget(1, 1_000)));
    await thrownBy(() => execute(BIG, budget(1, 1_000)));
    await execute("SELECT 1", budget(1, 1_000));

    expect(server.sessions()).toBe(before + opens);
  });

  test("one within its budget is answered whole", async () => {
    const { execute } = await agentOn(() => big(3_000));

    const answer = await execute(BIG, budget(3_000, 10_000_000));

    expect(answer.results[0]?.rowCount).toBe(3_000);
    expect((await pageOf(answer)).rows.map(([id]) => id)).toEqual(
      Array.from({ length: 3_000 }, (_, index) => index + 1),
    );
  });

  test.each([
    { count: 20, measured: 0 },
    { count: 3_000, measured: 3_000 },
  ])(
    "the values of $count rows are made once its session was reset, and none stands until then",
    async ({ count, measured }) => {
      // Those of a result larger than its first part are made one row at a time before, to be measured.
      const made: WeakRef<object>[] = [];
      const parse = JSON.parse;
      JSON.parse = (text, reviver) => {
        const value: unknown = parse(text, reviver);
        if (text.startsWith('{"letters"')) made.push(new WeakRef(value as object));
        return value;
      };
      cleanups.push(async () => (JSON.parse = parse));
      let sent = false;
      let atReset: { readonly made: number; readonly standing: number } | undefined;
      const { execute } = await opened(
        (sql) => {
          if (sql.includes("AS executes_programs")) return LEAST_PRIVILEGE;
          if (sent && sql === "DISCARD ALL") {
            Bun.gc(true);
            atReset = { made: made.length, standing: made.filter((value) => value.deref() !== undefined).length };
          }
          if (sql !== BIG) return undefined;
          sent = true;
          return [
            columns(["id", INT4], ["doc", JSONB]),
            ...Array.from({ length: count }, (_, id) =>
              row(String(id), `{"letters": "${LETTERS}", "wide": 9007199254740993}`),
            ),
            done(`SELECT ${count}`),
          ];
        },
        { context: { policy: AGENT } },
      );

      const source = (await execute(BIG, budget(3_000, 10_000_000))).results[0] as ResultSource;

      expect(atReset?.made).toBe(measured);
      // The last one may still lie on the stack.
      expect(atReset?.standing).toBeLessThan(10);
      expect(made.length).toBe(measured + count);
      const { rows } = await source.next({ ...PULL, maxRows: 2 });
      expect(rows[1]).toEqual([1, { letters: LETTERS, wide: "9007199254740993" }]);
      await source.close();
      expect([...source.jsonTexts!].map(({ row: at }) => at)).toEqual(Array.from({ length: count }, (_, id) => id));
    },
  );

  test("a document of very many items is its text, and the answer says so", async () => {
    const text = `[${Array.from({ length: 400_000 }, () => "[]").join(", ")}]`;
    const { execute } = await agentOn(() => [
      columns(["id", INT4], ["doc", JSONB]),
      row("1", text),
      row("2", "[1]"),
      done("SELECT 2"),
    ]);

    const answer = await execute(BIG, budget(10, 8_000_000));

    expect(answer.warnings).toEqual([staysTextWarning(["doc"])]);
    expect((await pageOf(answer)).rows.map(([, doc]) => doc)).toEqual([text, [1]]);
  });

  /** `count` rows of about three kilobytes, the second holding a document no runtime can write as JSON again. */
  function* withDeepDocument(count: number): Generator<Buffer> {
    const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    yield columns(["id", INT4], ["doc", JSONB], ["body", TEXT]);
    for (let id = 1; id <= count; id += 1) yield row(String(id), id === 2 ? deep : "{}", LETTERS.repeat(3));
    yield done(`SELECT ${count}`);
  }

  test("a document nested too deep to be measured keeps neither the refusal nor the session waiting", async () => {
    const { execute } = await agentOn(() => withDeepDocument(900));

    const error = await thrownBy(() => execute(BIG, budget(200, 262_144)));

    expect(error.message).toBe("Read-only execution exceeded the row budget: 900 rows > 200 allowed");
    expect((await execute("SELECT 1", budget(200, 262_144))).results[0]?.rowCount).toBe(0);
  });

  for (const count of [3, 900]) {
    test(`a document nested too deep in ${count} rows within the budget is refused as the value no page can hold`, async () => {
      const { execute } = await agentOn(() => withDeepDocument(count));

      const answer = await execute(BIG, budget(1_000, 10_000_000));

      expect((await thrownBy(() => pageOf(answer))).message).toContain("nested deeper than 256 arrays and objects");
    });
  }

  test("rows without a cell count against the budget too", async () => {
    const { execute } = await agentOn(() => [
      columns(),
      ...Array.from({ length: 20_000 }, () => row()),
      done("SELECT 20000"),
    ]);

    const error = await thrownBy(() => execute(BIG, budget(1_000, 10_000_000)));

    expect(error.message).toBe("Read-only execution exceeded the row budget: 20000 rows > 1000 allowed");
  });
});

describe("the connection of a statement that read a lot", () => {
  const STATEMENTS = ["SELECT a", "SELECT b"];

  /** A server that answers `text` with `mib` MiB of rows and leaves the session's transaction as `status` says. */
  const answering = (text: string, mib: number, status?: WireSession["status"]): AnswerTo => {
    return (sql, session) => {
      if (sql !== text) return undefined;
      if (status !== undefined) session.status = status;
      return [BIG_COLUMNS, ...bigRows(1, mib * 1_024), done(`SELECT ${mib * 1_024}`)];
    };
  };

  test.each([
    [3, 0],
    [5, 1],
  ])("after %d MiB the next statement is sent on %d new one", async (mib, opens) => {
    const { server, execute } = await opened(answering(BIG, mib));
    await execute(STATEMENTS[0]!);
    const before = server.sessions();

    const page = await pageOf(await execute(BIG), 10);
    expect(page.sourceEnd).toEqual({ rowCount: mib * 1_024 });
    await execute(STATEMENTS[1]!);

    expect(server.sessions()).toBe(before + opens);
  });

  test("it is used again where its text left a transaction open, until that ended", async () => {
    const { server, provider, handle, execute } = await opened(answering(`BEGIN; ${BIG}`, 5, "T"));
    await execute(STATEMENTS[0]!);
    const before = server.sessions();

    await pageOf(await execute(`BEGIN; ${BIG}`, { scope: "scope-1" }), 10);
    const ended = await provider.console.endScope?.(handle, { scope: "scope-1" }, callContext());

    expect(ended).toEqual({ openTransaction: "rolled-back" });
    await execute(STATEMENTS[0]!);
    expect(server.sessions()).toBe(before);
    await execute(STATEMENTS[1]!);
    expect(server.sessions()).toBe(before + 1);
  });

  test("several statements that read less each leave it open, however much they read together", async () => {
    const { server, execute } = await opened(answering(BIG, 3));
    await execute(STATEMENTS[0]!);
    const before = server.sessions();

    for (let statement = 0; statement < 3; statement += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one connection, one statement at a time.
      await pageOf(await execute(BIG), 10);
    }

    expect(server.sessions()).toBe(before);
  });

  test("it is not closed under a statement that a time limit gave up on, which goes on to its end", async () => {
    const { promise: gate, resolve: goOn } = Promise.withResolvers<void>();
    const { server, execute } = await opened(
      (sql) =>
        sql === BIG
          ? (async function* stalling() {
              yield BIG_COLUMNS;
              yield* bigRows(1, 5_000);
              await gate;
              yield done("SELECT 5000");
            })()
          : undefined,
      {
        connection: (port) => ({
          connectionString: `postgresql://reader@db.example.test:${port}/app?query_timeout=200`,
        }),
        context: { pool: { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 } },
      },
    );

    const before = server.sessions();

    expect((await thrownBy(async () => pageOf(await execute(BIG), 10))).message).toContain("Query read timeout");
    const next = execute(STATEMENTS[1]!);
    goOn();
    await next;

    expect(server.sessions()).toBe(before);
  });
});
