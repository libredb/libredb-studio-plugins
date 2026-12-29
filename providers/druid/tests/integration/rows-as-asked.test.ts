/**
 * A result read from Druid as Studio asks for it, over the package's own transport and a loopback listener that writes
 * no faster than its socket is read: how much of a large result is taken, what the close of a page that is full early
 * does to its statement, and what the session's sockets leave free. The calls are the served record's, so every batch
 * and every close is read as Studio's host reads it.
 *
 * A result that ends within its first part is answered whole, which the package's other tests hold, and
 * tests/unit/statement-answer.test.ts cuts every kind of answer at every byte.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  defineProvider,
  encodedRowBytes,
  type ExecuteAnswer,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  ROW_QUEUE_ROWS,
  type RowBatch,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { openHttpTransport } from "../../src/http-transport";
import { DRUID_FUNCTIONS } from "../../src/overlay";
import { druidProviderImpl } from "../../src/provider";
import type { DruidTransport, OpenDruidTransport } from "../../src/transport";
import { LOOPBACK_LOOKUP } from "../helpers/http-server";

const MIB = 1_048_576;
/** Rows of about 1 KiB on the wire: 256 of them are the first part. */
const FILLER = "x".repeat(1000);
/** As many of those rows as 32 MiB hold, which no loopback socket takes unread. */
const MANY = 32_768;

const HEAD = '[["n","body"],["LONG","STRING"],["BIGINT","VARCHAR"]';
const INCOMPLETE = "Druid ended the response before it was complete, so the result is incomplete";
const CLOSED = "Druid request failed: The connection was closed, so the request did not complete";

/** What the scripted server answers a statement with. */
interface Script {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  /** The body, made a piece at a time as the socket takes them. */
  readonly body: () => Iterable<string>;
  /** What comes after the pieces in the place of the body's end: the end of the connection, or nothing. */
  readonly then?: "cut" | "nothing";
}

/** Rows `from` to `to`, each after a comma: its number and the filler, in pieces of 64 rows. */
function* numbered(from: number, to: number, filler = FILLER): Iterable<string> {
  for (let at = from; at <= to; at += 64) {
    let piece = "";
    for (let n = at; n <= Math.min(to, at + 63); n += 1) piece += `,[${n},"${filler}"]`;
    yield piece;
  }
}

const rowsOf = (count: number, filler = FILLER): Script => ({
  body: function* () {
    yield HEAD;
    yield* numbered(1, count, filler);
    yield "]\n";
  },
});

let server: Server;
let scripts: Map<string, Script>;
/** What the server waits for before it answers a request, by the name `requests` has for it. */
let holds: Map<string, Promise<void>>;
/** Every request as `<method> <statement>`, a cancel by the statement that ran under its id. */
let requests: string[];
/** The context of every statement. */
let contexts: Record<string, unknown>[];
let onRequest: (request: string) => void;
/** The bytes the server has written of each statement, and how each answer's connection ended. */
let written: Map<string, number>;
let ended: Map<string, Promise<"whole" | "cut">>;
const cleanups: (() => Promise<unknown>)[] = [];

/** The statements the server was sent, by query id. */
type Statements = Map<string, { readonly query: string; readonly response: ServerResponse }>;

async function answer(request: IncomingMessage, response: ServerResponse, statements: Statements) {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  if (request.method === "DELETE") {
    const statement = statements.get(decodeURIComponent(request.url!.split("/").at(-1)!));
    await arrived(`DELETE ${statement?.query}`);
    const status = cancelStatuses.length > 1 ? cancelStatuses.shift()! : cancelStatuses[0]!;
    // The statement ends before its end is answered, which frees its connection where the client still holds it.
    if (status === 202) statement?.response.destroy();
    response.writeHead(status).end();
    return;
  }
  const { query, context } = JSON.parse(text) as { query: string; context: Record<string, unknown> };
  statements.set(String(context.sqlQueryId), { query, response });
  contexts.push(context);
  ended.set(
    query,
    new Promise((resolve) => {
      response.once("close", () => resolve(response.writableFinished ? "whole" : "cut"));
    }),
  );
  await arrived(`POST ${query}`);
  // A system table has no rows here, and any other statement one.
  const script = scripts.get(query) ?? { body: () => [query.includes("sys.") ? `${HEAD}]` : `${HEAD},[1,"one"]]`] };
  response.writeHead(script.status ?? 200, { "content-type": "application/json", ...script.headers });
  for (const piece of script.body()) {
    if (response.destroyed) return;
    written.set(query, (written.get(query) ?? 0) + piece.length);
    // oxlint-disable-next-line no-await-in-loop -- a piece is written once the socket took the one before.
    if (!response.write(piece)) await taken(response);
  }
  if (script.then === "cut") response.destroy();
  else if (script.then === undefined) response.end();
}

/** Settles once the socket took what was written, or closed. */
function taken(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      response.off("drain", settle).off("close", settle);
      resolve();
    };
    response.once("drain", settle).once("close", settle);
  });
}

/** Notes `request`, and settles once nothing holds it. */
async function arrived(request: string): Promise<void> {
  requests.push(request);
  onRequest(request);
  await holds.get(request);
}

/** What the cancels are answered with, in turn, and the last of them for every one after it. */
let cancelStatuses: number[];

beforeEach(async () => {
  scripts = new Map();
  holds = new Map();
  requests = [];
  contexts = [];
  onRequest = () => {};
  written = new Map();
  ended = new Map();
  cancelStatuses = [202];
  const statements: Statements = new Map();
  server = createServer((request, response) => {
    answer(request, response, statements).catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
});

afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function callContext(signal: AbortSignal = AbortSignal.timeout(60_000), leftMs = 60_000): CallContext {
  return {
    deadline: Date.now() + leftMs,
    signal,
    env: { get: () => undefined },
    socketEgress: { lookup: () => LOOPBACK_LOOKUP("127.0.0.1")! },
  };
}

/** The transport of the session that opened last. */
let transport: DruidTransport;
const openTransport: OpenDruidTransport = (...asked) => (transport = openHttpTransport(...asked));

/** The served record's calls on one open session, the requests of the open forgotten. */
async function opened() {
  const provider = serve(defineProvider(manifest, druidProviderImpl(openTransport), DRUID_FUNCTIONS));
  const context: OpenContext = {
    ...callContext(),
    engine: "druid",
    connectionId: "druid-1",
    connection: { host: "127.0.0.1", port: (server.address() as AddressInfo).port },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: false,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  };
  const { handle } = await provider.open(context);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await provider.close(handle, callContext());
  };
  cleanups.push(close);
  requests.length = 0;
  contexts.length = 0;
  return {
    execute: (statement: string, ctx: CallContext = callContext()): Promise<ExecuteAnswer> =>
      provider.console.execute(handle, { statement, page: { unlimited: true } }, ctx),
    sessions: () => provider.monitoring?.panel?.(handle, { panel: "activeSessions", limit: 10 }, callContext()),
    close,
  };
}

/** One page of the answer's result, at most `maxRows` rows of it. */
function pageOf(answered: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
  return pumpPage(
    answered.results[0] as ResultSource,
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );
}

/** The kind and the words `call` was refused with. */
async function refusalOf(call: () => Promise<unknown>): Promise<{ kind: string | undefined; message: string }> {
  try {
    await call();
  } catch (error) {
    const record = (error as { [PROVIDER_ERROR_KEY]?: { kind: string } })[PROVIDER_ERROR_KEY];
    return { kind: record?.kind, message: (error as Error).message };
  }
  throw new Error("the call answered where it had to fail");
}

/** Settles once the server has `request`. Called before what sends it. */
function arrivalOf(request: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const before = onRequest;
  onRequest = (seen) => {
    before(seen);
    if (seen === request) resolve();
  };
  return promise;
}

const LIMIT: BatchLimit = {
  maxRows: 1000,
  maxBytes: BATCH_MAX_BYTES,
  measure: encodedRowBytes,
  readsNextRowBytes: true,
};
const LARGE = "SELECT n, body FROM large";
/** A statement that is not known to only read. */
const SETS = "SET useCache = false; SELECT n, body FROM large";
const deletes = () => requests.filter((request) => request.startsWith("DELETE")).sort();
const posts = () => requests.filter((request) => request.startsWith("POST"));

describe("a large result", () => {
  test("is answered with its first part, and the server keeps the rest", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();

    const { results, pageApplied } = await execute(LARGE);

    expect(results[0]?.columns).toEqual([
      { name: "n", type: "BIGINT" },
      { name: "body", type: "VARCHAR" },
    ]);
    expect(results[0]?.rowCount).toBeUndefined();
    expect(results[0]?.runsWhole).toBeUndefined();
    expect(pageApplied).toBe(false);
    await results[0]?.close();
    expect(await ended.get(LARGE)).toBe("cut");
    expect(written.get(LARGE)).toBeLessThan((MANY * 1000) / 2);
  });

  test("is read once and in its order, and its close says the count", async () => {
    scripts.set(LARGE, rowsOf(9000));
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE));

    expect(page.end).toBe("done");
    expect(page.rows.map(([n]) => n)).toEqual(Array.from({ length: 9000 }, (_, at) => at + 1));
    expect(page.rows.every(([, body]) => body === FILLER)).toBe(true);
    expect(page.sourceEnd).toEqual({ rowCount: 9000 });
    expect(requests).toEqual([`POST ${LARGE}`]);
  });

  test("of many small rows is one too", async () => {
    const count = 10 * ROW_QUEUE_ROWS;
    scripts.set(LARGE, rowsOf(count, ""));
    const { execute } = await opened();

    const answered = await execute(LARGE);

    expect(answered.results[0]?.rowCount).toBeUndefined();
    expect((await pageOf(answered)).sourceEnd).toEqual({ rowCount: count });
  });

  test.each([
    { statement: "SET sqlStringifyArrays = false; SELECT n, items FROM lists", rows: 10, end: { rowCount: 3 } },
    // Of a Broker whose own settings say so, whose answer has not ended.
    { statement: "SELECT n, items FROM lists", rows: 2, end: {} },
    { statement: "SET sqlStringifyArrays = false; SELECT n, items FROM lists", rows: 1, end: { rowCount: 3 } },
  ])(
    "says at its end where a list of too many items is the text it came as: $statement, $rows rows shown",
    async ({ statement, rows, end }) => {
      const list = `[${"1,".repeat(600_000)}1]`;
      scripts.set(statement, {
        body: () => [
          '[["n","items"],["LONG","ARRAY<LONG>"],["BIGINT","ARRAY"],[1,[1,2]],',
          `[2,${list}],[3,null]`,
          ...(rows === 2 ? [] : ["]"]),
        ],
        ...(rows === 2 ? { then: "nothing" } : {}),
      });
      const { execute } = await opened();

      const page = await pageOf(await execute(statement), rows);

      const all = [
        [1, [1, 2]],
        [2, list],
        [3, null],
      ];
      expect(page.rows).toEqual(all.slice(0, rows));
      expect(page.sourceEnd).toEqual(rows > 1 ? { ...end, warnings: [staysTextWarning(["items"])] } : end);
    },
  );

  test("of small rows is answered at 10,000 of them, however few bytes they are", async () => {
    scripts.set(LARGE, {
      body: function* () {
        yield HEAD;
        yield* numbered(1, ROW_QUEUE_ROWS, "");
        // The element before a comma is over.
        yield ",";
      },
      then: "nothing",
    });
    const { execute } = await opened();

    const answered = await execute(LARGE);

    expect((await pageOf(answered, ROW_QUEUE_ROWS)).rows).toHaveLength(ROW_QUEUE_ROWS);
  });

  test("says with the answer that segments were unavailable", async () => {
    const headers = { "x-druid-response-context": '{"missingSegments":[{},{}]}' };
    scripts.set(LARGE, { ...rowsOf(9000), headers });
    const { execute } = await opened();

    const answered = await execute(LARGE);

    expect(answered.warnings).toEqual([
      { message: "This result is incomplete: 2 segments of the queried data were unavailable." },
    ]);
    expect((await pageOf(answered)).sourceEnd).toEqual({ rowCount: 9000 });
  });

  test("a result under the first part is answered whole, with its count", async () => {
    scripts.set(LARGE, rowsOf(200));
    const { execute } = await opened();

    const answered = await execute(LARGE);

    expect(answered.results[0]).toMatchObject({ rowCount: 200, runsWhole: true });
    expect((await pageOf(answered)).sourceEnd).toBeUndefined();
  });

  test("nothing of a statement is kept once it is over, however it ended", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const failing = `${LARGE} WHERE n > 0`;
    scripts.set(failing, { status: 400, body: () => ['{"category":"INVALID_INPUT","errorMessage":"no such column"}'] });
    const { execute } = await opened();
    // The answers a session's close would end, which nothing else tells.
    const { reading } = transport as unknown as { readonly reading: ReadonlySet<unknown> };

    const answered = await execute(LARGE);
    expect(reading.size).toBe(1);
    await pageOf(answered, 10);
    await pageOf(await execute(LARGE));
    await execute("SELECT 1");
    await refusalOf(() => execute(failing));

    expect(reading.size).toBe(0);
  });

  test("each statement runs under an id of its own, beside its time limit", async () => {
    const { execute } = await opened();

    await execute("SELECT 1");
    await execute("SELECT 1");

    expect(new Set(contexts.map(({ sqlQueryId }) => sqlQueryId)).size).toBe(2);
    expect(contexts[0]).toEqual({ timeout: expect.any(Number), sqlQueryId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });
});

describe("a page that is full early", () => {
  test("ends a statement that only reads on the server, once", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE), 10);

    expect(page.rows).toHaveLength(10);
    expect(page.end).toBe("row-limit");
    // Its count is not known: the rows that were left are not counted.
    expect(page.sourceEnd).toEqual({});
    expect(requests).toEqual([`POST ${LARGE}`, `DELETE ${LARGE}`]);
    expect(await ended.get(LARGE)).toBe("cut");
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test("reads one that is not known to only read to its end, and keeps none of its rows", async () => {
    scripts.set(SETS, rowsOf(MANY));
    const { execute } = await opened();

    const answered = await execute(SETS);
    expect(answered.results[0]?.runsWhole).toBe(true);
    const page = await pageOf(answered, 10);

    expect(page.rows).toHaveLength(10);
    expect(page.sourceEnd).toEqual({ rowCount: MANY });
    expect(requests).toEqual([`POST ${SETS}`]);
    expect(await ended.get(SETS)).toBe("whole");
  });

  test.each([404, 500])("is the page it is where the server answers its end with %d", async (status) => {
    cancelStatuses = [status];
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();

    expect((await pageOf(await execute(LARGE), 10)).rows).toHaveLength(10);
    // The server had begun to answer the statement, so one it does not know any more is over.
    expect(deletes()).toHaveLength(1);
  });

  test("waits no longer than five seconds for the server to end it", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    holds.set(`DELETE ${LARGE}`, new Promise<void>(() => {}));
    const { execute } = await opened();
    const answered = await execute(LARGE);
    fireTimeoutsOf(5000);

    expect((await pageOf(answered, 10)).rows).toHaveLength(10);
  });
});

/** Has every deadline of `ms` fire once whoever asked for it waits. */
function fireTimeoutsOf(ms: number): void {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spied = spyOn(AbortSignal, "timeout").mockImplementation((asked) => {
    if (asked !== ms) return timeout(asked);
    const deadline = new AbortController();
    queueMicrotask(() => deadline.abort(new DOMException("The operation timed out.", "TimeoutError")));
    return deadline.signal;
  });
  cleanups.push(async () => spied.mockRestore());
}

describe("a statement that fails after its first rows", () => {
  /** As Druid fails then: the body ends after a whole row, without the end of its list. */
  const failing = (count: number): Script => ({
    body: function* () {
      yield HEAD;
      yield* numbered(1, count);
    },
  });

  test.each([LARGE, SETS])("fails the pull, once, and leaves nothing to end: %s", async (statement) => {
    scripts.set(statement, failing(9000));
    const { execute } = await opened();

    const answered = await execute(statement);

    expect(await refusalOf(() => pageOf(answered))).toEqual({ kind: "database", message: INCOMPLETE });
    expect(deletes()).toEqual([]);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test.each(["ends", "cuts"] as const)(
    "says after a long wait that the wait may be why, where the server %s it",
    async (how) => {
      // As the Broker closes an answer that nobody read for five minutes.
      scripts.set(LARGE, { ...failing(9000), ...(how === "cuts" ? { then: "cut" } : {}) });
      const { execute } = await opened();
      const answered = await execute(LARGE);
      const now = performance.now.bind(performance);
      const clock = spyOn(performance, "now").mockImplementation(() => now() + 301_000);
      cleanups.push(async () => clock.mockRestore());

      const { kind, message } = await refusalOf(() => pageOf(answered));

      expect(kind).toBe("database");
      expect(message).toStartWith(
        "Druid ended the response in the middle of the result, whose rows had waited 301 seconds",
      );
    },
  );

  test("fails every later pull with the same words, and never answers it nothing", async () => {
    scripts.set(LARGE, failing(400));
    const { execute } = await opened();
    const [source] = (await execute(LARGE)).results as [ResultSource];
    const next = () => source.next({ ...LIMIT, maxRows: 1e6 });

    await next();
    for (;;) if ((await refusalOf(next).catch(() => undefined)) !== undefined) break;

    expect(await refusalOf(next)).toEqual({ kind: "database", message: INCOMPLETE });
    expect(await source.close()).toEqual({});
  });

  test("fails the close where its rows were read to nobody", async () => {
    scripts.set(SETS, failing(9000));
    const { execute } = await opened();

    const answered = await execute(SETS);

    expect(await refusalOf(() => pageOf(answered, 10))).toEqual({ kind: "database", message: INCOMPLETE });
  });

  test("leaves a page that was full before it as it is", async () => {
    scripts.set(LARGE, failing(9000));
    const { execute } = await opened();

    expect((await pageOf(await execute(LARGE), 10)).rows).toHaveLength(10);
  });

  test("with the words of a gateway, and not of Druid, is ended on the server, which may still run it", async () => {
    const page = "<html><body>504 Gateway Time-out</body></html>";
    scripts.set(LARGE, { status: 504, headers: { "content-type": "text/html" }, body: () => [page] });
    const { execute } = await opened();

    const { kind, message } = await refusalOf(() => execute(LARGE));

    expect({ kind, message }).toEqual({ kind: "database", message: "Druid request failed with HTTP 504" });
    expect(requests).toEqual([`POST ${LARGE}`, `DELETE ${LARGE}`]);
  });

  test("with its connection, before any answer, is told at once where the server does not know it any more", async () => {
    cancelStatuses = [404];
    scripts.set(LARGE, { body: () => [], then: "cut" });
    const { execute } = await opened();

    const { kind, message } = await refusalOf(() => execute(LARGE));

    expect(kind).toBe("connection");
    expect(message).toContain("was reset");
    expect(requests).toEqual([`POST ${LARGE}`, `DELETE ${LARGE}`]);
  });

  test("before its first part came fails the call", async () => {
    scripts.set(LARGE, failing(3));
    const { execute } = await opened();

    expect(await refusalOf(() => execute(LARGE))).toEqual({ kind: "database", message: INCOMPLETE });
  });
});

describe("a call that is given up", () => {
  const cancelled = { kind: "database", message: "Druid request failed: The request was cancelled" };

  test("ends a statement whose rows wait, which fails the pull after them", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();
    const controller = new AbortController();
    const [source] = (await execute(LARGE, callContext(controller.signal))).results as [ResultSource];
    controller.abort();
    // The first part was read before.
    await source.next({ ...LIMIT, maxRows: 1e6 });

    const refused = await refusalOf(() => source.next(LIMIT));

    expect(refused).toEqual(cancelled);
    expect(await source.close()).toEqual({});
    expect(deletes()).toEqual([`DELETE ${LARGE}`]);
  });

  test("ends one that has not answered yet", async () => {
    holds.set(`POST ${LARGE}`, new Promise<void>(() => {}));
    const { execute } = await opened();
    const asked = arrivalOf(`POST ${LARGE}`);
    const controller = new AbortController();
    const refused = refusalOf(() => execute(LARGE, callContext(controller.signal)));
    await asked;
    controller.abort();

    expect(await refused).toEqual(cancelled);
    expect(requests).toEqual([`POST ${LARGE}`, `DELETE ${LARGE}`]);
  });

  test("asks again for the end of one that the server does not know yet, until it does", async () => {
    cancelStatuses = [404, 404, 202];
    holds.set(`POST ${LARGE}`, new Promise<void>(() => {}));
    const { execute } = await opened();
    const asked = arrivalOf(`POST ${LARGE}`);
    const controller = new AbortController();
    const refused = refusalOf(() => execute(LARGE, callContext(controller.signal)));
    await asked;
    const stoppedAt = performance.now();
    controller.abort();

    expect(await refused).toEqual(cancelled);
    expect(deletes()).toEqual(Array.from({ length: 3 }, () => `DELETE ${LARGE}`));
    // A tenth of a second between two of them, for one that is slow to know it is asked no faster.
    expect(performance.now() - stoppedAt).toBeGreaterThan(150);
  });

  test.each([
    { when: "before its end was asked for", asked: 1 },
    { when: "after that", asked: 2 },
  ])("asks no more for the end of one that was sent five seconds ago, $when", async ({ asked }) => {
    cancelStatuses = [404];
    holds.set(`POST ${LARGE}`, new Promise<void>(() => {}));
    const { execute } = await opened();
    const now = performance.now.bind(performance);
    let passed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now() + passed);
    cleanups.push(async () => clock.mockRestore());
    const sent = arrivalOf(`POST ${LARGE}`);
    const controller = new AbortController();
    const refused = refusalOf(() => execute(LARGE, callContext(controller.signal)));
    await sent;
    if (asked === 1) passed = 5000;
    const first = arrivalOf(`DELETE ${LARGE}`);
    controller.abort();
    await first;
    passed = 5000;

    expect(await refused).toEqual(cancelled);
    expect(deletes().length).toBeLessThanOrEqual(asked);
  });

  test("leaves nothing to end of one that still stood in line for a connection", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();
    await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    const controller = new AbortController();
    const refused = refusalOf(() => execute("SELECT 2", callContext(controller.signal)));
    controller.abort();

    expect(await refused).toEqual(cancelled);
    expect(deletes()).toEqual([]);
  });

  test("asks for no end of one that is not known to only read", async () => {
    scripts.set(SETS, rowsOf(MANY));
    const { execute } = await opened();
    const controller = new AbortController();
    const answered = await execute(SETS, callContext(controller.signal));
    controller.abort();

    expect(await refusalOf(() => pageOf(answered))).toEqual(cancelled);
    expect(deletes()).toEqual([]);
  });

  test("at its deadline is a timeout, also while its rows wait", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute } = await opened();
    const answered = await execute(LARGE, callContext(undefined, 300));
    expect(await ended.get(LARGE)).toBe("cut");

    expect(await refusalOf(() => pageOf(answered))).toEqual({
      kind: "timeout",
      message: "Druid request failed: The request did not finish within its time limit",
    });
    expect(deletes()).toEqual([`DELETE ${LARGE}`]);
  });
});

describe("the session's sockets", () => {
  test("a panel and the end of a statement do not wait for sixteen answers whose rows wait, a statement does", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute, sessions } = await opened();
    const waiting = await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    const another = execute("SELECT 1");

    expect(await sessions()).toEqual({ activeSessions: [] });
    expect(posts()).not.toContain("POST SELECT 1");

    await waiting[0]!.results[0]!.close();
    expect(deletes()).toHaveLength(1);
    expect((await pageOf(await another)).rows).toEqual([[1, "one"]]);
    await Promise.all(waiting.slice(1).map(({ results }) => results[0]!.close()));
  });

  test("eight panels are read at once, and the end of a statement does not wait for them", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute, sessions } = await opened();
    await sessions();
    const [panel] = posts() as [string];
    requests.length = 0;
    const answered = await execute(LARGE);
    const panels = Promise.withResolvers<void>();
    holds.set(panel, panels.promise);
    const reads = Array.from({ length: 9 }, () => sessions());

    await answered.results[0]!.close();

    expect(deletes()).toHaveLength(1);
    expect(posts().filter((request) => request === panel)).toHaveLength(8);
    panels.resolve();
    expect(await Promise.all(reads)).toHaveLength(9);
  });

  test("four ends are asked for at once", async () => {
    const names = [1, 2, 3, 4, 5].map((n) => `SELECT ${n} FROM large`);
    const { execute, sessions } = await opened();
    const ends = Promise.withResolvers<void>();
    const answers: ExecuteAnswer[] = [];
    for (const name of names) {
      scripts.set(name, rowsOf(MANY));
      holds.set(`DELETE ${name}`, ends.promise);
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      answers.push(await execute(name));
    }
    const fourth = arrivalOf(`DELETE ${names[3]}`);
    const closes = answers.map(({ results }) => results[0]!.close());
    await fourth;
    await sessions();

    expect(deletes()).toHaveLength(4);
    ends.resolve();
    await Promise.all(closes);
    expect(deletes()).toHaveLength(5);
  });
});

describe("a session that closes", () => {
  test("ends every statement that only reads and whose rows wait, and fails their next pull", async () => {
    const other = `${LARGE} WHERE n > 0`;
    scripts.set(LARGE, rowsOf(MANY));
    scripts.set(other, rowsOf(MANY));
    const { execute, close } = await opened();
    const answers = [await execute(LARGE), await execute(other)];

    await close();

    expect(deletes()).toEqual([`DELETE ${LARGE}`, `DELETE ${other}`]);
    for (const answered of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(() => pageOf(answered))).toEqual({ kind: "database", message: CLOSED });
    }
    expect(deletes()).toHaveLength(2);
  });

  test("asks for no end of one that is not known to only read, and of none that is over", async () => {
    scripts.set(LARGE, rowsOf(9000));
    scripts.set(SETS, rowsOf(MANY));
    const { execute, close } = await opened();
    await pageOf(await execute(LARGE));
    await execute("SELECT 1");
    await execute(SETS);

    await close();

    expect(deletes()).toEqual([]);
  });

  test("ends one that has not answered yet, and tells it the connection was closed", async () => {
    holds.set(`POST ${LARGE}`, new Promise<void>(() => {}));
    const { execute, close } = await opened();
    const asked = arrivalOf(`POST ${LARGE}`);
    const refused = refusalOf(() => execute(LARGE));
    await asked;

    await close();

    expect(deletes()).toEqual([`DELETE ${LARGE}`]);
    expect(await refused).toEqual({ kind: "database", message: CLOSED });
  });

  test("fails the reads of a panel that wait, and sends none that stood in line", async () => {
    const { sessions, close } = await opened();
    await sessions();
    const [panel] = posts() as [string];
    requests.length = 0;
    holds.set(panel, new Promise<void>(() => {}));
    const first = arrivalOf(panel);
    const reads = Array.from({ length: 9 }, () => refusalOf(async () => sessions()));
    await first;

    await close();

    expect(new Set((await Promise.all(reads)).map(({ message }) => message))).toEqual(new Set([CLOSED]));
    expect(posts().length).toBeLessThanOrEqual(8);
  });

  test("sends no statement that still stood in line for a connection", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute, close } = await opened();
    await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    const inLine = [SETS, "INSERT INTO t SELECT 1", "SELECT 2"].map((statement) => refusalOf(() => execute(statement)));

    await close();

    const refused = { kind: "database", message: CLOSED };
    expect(await Promise.all(inLine)).toEqual([refused, refused, refused]);
    // None of them ran, so none is there to end.
    expect(deletes()).toEqual(Array.from({ length: 16 }, () => `DELETE ${LARGE}`));
    // Whatever was sent before this came before it.
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ query: "after the close", context: {} });
    await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body });
    expect(posts()).toEqual([...Array.from({ length: 16 }, () => `POST ${LARGE}`), "POST after the close"]);
  });

  test("leaves no connection open, nor that of an end it asked for", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    const { execute, close } = await opened();
    await execute(LARGE);

    await close();

    expect(deletes()).toHaveLength(1);
    const open = () => new Promise<number>((resolve) => server.getConnections((_, count) => resolve(count)));
    const until = performance.now() + 1000;
    // oxlint-disable-next-line no-await-in-loop -- until the server saw them close, which an idle one takes seconds for.
    while ((await open()) > 0 && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await open()).toBe(0);
  });

  test("waits no longer than five seconds for the server to end them", async () => {
    scripts.set(LARGE, rowsOf(MANY));
    holds.set(`DELETE ${LARGE}`, new Promise<void>(() => {}));
    const { execute, close } = await opened();
    await execute(LARGE);
    fireTimeoutsOf(5000);

    await close();

    expect(posts()).toEqual([`POST ${LARGE}`]);
  });
});

describe("a bound", () => {
  test("a read of a panel's is refused past 32 MiB", async () => {
    const { sessions } = await opened();
    await sessions();
    scripts.set(posts()[0]!.slice("POST ".length), rowsOf(MANY + 1000));

    const { message } = await refusalOf(async () => sessions());

    expect(message).toStartWith("Druid answered one of Studio's own reads with more than 32 MiB");
  });
});

describe("a row that is large by itself", () => {
  /** One row of `mib` MiB after a comma, its number first. */
  function* large(n: number, mib: number): Iterable<string> {
    yield `,[${n},"`;
    for (let at = 0; at < mib; at += 1) yield "x".repeat(MIB);
    yield '"]';
  }
  const script = (...rows: Iterable<string>[]): Script => ({
    body: function* () {
      yield HEAD;
      for (const row of rows) yield* row;
      yield "]";
    },
  });
  const saidOf = ({ rows, ...said }: RowBatch) => ({ rows: rows.map(([n]) => n), ...said });

  test("is announced before it is read, also as the first one", async () => {
    scripts.set(LARGE, script(large(1, 30)));
    const { execute } = await opened();

    const [source] = (await execute(LARGE)).results as [ResultSource];

    expect(source.columns).toHaveLength(2);
    expect(saidOf(await source.next(LIMIT))).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    // What was read of it and what the sockets on both sides hold.
    expect(written.get(LARGE)).toBeLessThan(20 * MIB);
    const { rows } = await source.next(LIMIT);
    expect(String(rows[0]?.[1])).toHaveLength(30 * MIB);
    expect(await source.next(LIMIT)).toEqual({ rows: [], done: true });
    expect(await source.close()).toEqual({ rowCount: 1 });
  });

  test("is announced with the rows before it, and the next such row with a pull of its own", async () => {
    scripts.set(LARGE, script([',[1,"one"]'], large(2, 3), large(3, 3)));
    const { execute } = await opened();

    const [source] = (await execute(LARGE)).results as [ResultSource];
    const pulls: { rows: unknown[]; done: boolean; nextRowBytes?: number }[] = [];
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    while (pulls.at(-1)?.done !== true) pulls.push(saidOf(await source.next(LIMIT)));

    expect(pulls[0]).toEqual({ rows: [1], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(pulls.flatMap(({ rows }) => rows)).toEqual([1, 2, 3]);
    expect(pulls.filter(({ nextRowBytes }) => nextRowBytes !== undefined)).toHaveLength(2);
    expect(pulls.some(({ rows, done }, at) => !done && rows.length === 0 && pulls[at + 1]?.rows.length === 0)).toBe(
      false,
    );
  });

  test("is answered to a host that does not read its size", async () => {
    scripts.set(LARGE, script(large(1, 3)));
    const { execute } = await opened();
    const { readsNextRowBytes: _, ...limit } = LIMIT;

    const [source] = (await execute(LARGE)).results as [ResultSource];

    expect(saidOf(await source.next(limit))).toEqual({ rows: [1], done: false });
  });

  test("is read whole by a page, and by the close of a statement that is read to its end", async () => {
    for (const statement of [LARGE, SETS]) scripts.set(statement, script(large(1, 20), large(2, 3)));
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE));
    const [source] = (await execute(SETS)).results as [ResultSource];

    expect(page.rows.map(([, body]) => String(body).length)).toEqual([20 * MIB, 3 * MIB]);
    expect(await source.close()).toEqual({ rowCount: 2 });
  });

  test("of more than 32 MiB is refused with what to ask for instead, and its statement ended", async () => {
    scripts.set(LARGE, script(large(1, 40)));
    const { execute } = await opened();

    const answered = await execute(LARGE);

    expect(await refusalOf(() => pageOf(answered))).toEqual({
      kind: "database",
      message:
        "One row of the result is larger than 32 MiB and cannot be read here, so the result was not read further. Select fewer columns, or a part of the largest value, for example with SUBSTRING().",
    });
    expect(deletes()).toEqual([`DELETE ${LARGE}`]);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });
});
