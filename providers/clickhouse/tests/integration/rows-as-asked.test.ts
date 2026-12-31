/**
 * An editor's statement whose rows are read from the server as they are asked for, driven through the package's served
 * record against a listener on a loopback socket (tests/helpers/http-server.ts), which writes an answer as its client
 * takes it.
 *
 * The answers are written as ClickHouse 26.7.1.1315 writes them: the rows of a JSONCompact envelope a line each, and a
 * failure in their middle as a fenced trailer after which the connection is closed and the body never ends.
 * tests/live/clickhouse-large-result-live.ts drives the same calls against that server. A test waits for what the
 * listener received or saw closed, never for a timer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  CLEANUP_DEADLINE_MS,
  encodedRowBytes,
  type ExecuteAnswer,
  type ExecuteRequest,
  PAGE_MAX_BYTES,
  type Page,
  type ProviderImpl,
  pumpPage,
  type ResultSource,
  ROW_MAX_PARTS,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, type ProviderErrorRecord } from "@libredb/provider-sdk/errors";
import { type ServedHandle, serve } from "@libredb/provider-sdk/testing";
import { STATEMENT_END_DEADLINE_MS } from "../../src/cancel";
import { ANSWER_TOO_LARGE } from "../../src/http-transport";
import record from "../../src/index";
import { OWN_FORMAT_TOO_LARGE, ROW_TOO_LARGE } from "../../src/results";
import { type HttpReply, type HttpServer, type ReceivedRequest, startHttpServer } from "../helpers/http-server";
import { DENIED, jsonReply, writeReply } from "../helpers/scripted-server";

const TAG = "tiftzgbybyhbyujr";
const HEAD =
  '{\n\t"meta":\n\t[\n\t\t{ "name": "n", "type": "UInt32" },\n\t\t{ "name": "body", "type": "String" }\n\t],\n\n\t"data":\n\t[\n';
const TAGGED = { "x-clickhouse-exception-tag": TAG };
/** More rows than the connection and both sides' buffers hold: about 60 MB. */
const MANY = 300_000;
const BODY = "x".repeat(200);

/** The trailer of a failure in the middle of the rows, as the server writes it. */
const trailer = (message: string) =>
  `\r\n__exception__\r\n${TAG}\r\n${message} (version 26.7.1.1315 (official build))\n108 ${TAG}\r\n__exception__\r\n`;
const BOOM = "Code: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";
const CANCELLED = "Code: 394. DB::Exception: Query was cancelled. (QUERY_WAS_CANCELLED)";

/** How many chunks of an answer were asked for, each of 100 rows. */
let written = 0;

/** An envelope's text up to its `rows`-th row, 100 rows a chunk. */
function* rowsText(rows: number): Generator<string> {
  yield HEAD;
  for (let from = 0; from < rows; from += 100) {
    const lines = Array.from({ length: 100 }, (_, index) => `\t\t[${from + index}, "${BODY}"]`);
    written += 1;
    yield `${from === 0 ? "" : ",\n"}${lines.join(",\n")}`;
  }
}

function* whole(rows: number): Generator<string> {
  yield* rowsText(rows);
  yield `\n\t],\n\n\t"rows": ${rows},\n\n\t"statistics":\n\t{\n\t\t"elapsed": 0.5\n\t}\n}\n`;
}

function* failing(rows: number, message = BOOM): Generator<string> {
  yield* rowsText(rows);
  yield trailer(message);
}

const large = (rows = MANY): HttpReply => ({ chunks: whole(rows), headers: TAGGED });
const failed = (rows: number): HttpReply => ({ chunks: failing(rows), headers: TAGGED, cutAfterChunks: true });
const ONE = jsonReply([{ n: "1" }]);
const KILLED = jsonReply([{ kill_status: "finished", query_id: "q", user: "u", query: "SELECT" }]);

let server: HttpServer;
let provider: ProviderImpl<ServedHandle>;
let handle: ServedHandle;

beforeAll(async () => {
  server = await startHttpServer(() => ONE);
  provider = serve(record);
});

afterAll(async () => {
  await server.close();
});

beforeEach(async () => {
  written = 0;
  server.replyFor = () => ONE;
  handle = await openSession();
  server.received.length = 0;
});

function callContext(signal: AbortSignal = AbortSignal.timeout(20_000)): CallContext {
  return {
    deadline: Date.now() + 20_000,
    signal,
    env: { get: () => undefined },
    socketEgress: { lookup: () => dnsLookup as unknown as LookupFunction },
  };
}

async function openSession(): Promise<ServedHandle> {
  const opened = await provider.open({
    ...callContext(),
    engine: "clickhouse",
    connectionId: "ch-rows",
    connection: { host: "127.0.0.1", port: server.port, user: "libredb", password: randomUUID(), database: "demo" },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  });
  return opened.handle;
}

/** Answers `statement` with `reply`, a KILL as one that reached it, and anything else with one row. */
function answering(statement: string, reply: () => HttpReply): void {
  server.replyFor = ({ body }) => (body === statement ? reply() : body.startsWith("KILL") ? KILLED : ONE);
}

/**
 * Answers every statement that begins with `SELECT * FROM held` with rows that go on until its own KILL arrives, and
 * then ends it as the server ends a cancelled one. So such an answer holds its socket until then, also while its rows
 * are read to nobody. A KILL is answered with `kill`, and anything else with one row.
 */
function holding(kill: (statement: string) => HttpReply = () => KILLED): void {
  async function* chunks(killed: Promise<unknown>): AsyncGenerator<string> {
    yield* rowsText(5_000);
    await killed;
    yield trailer(CANCELLED);
  }
  server.replyFor = ({ body, params }) => {
    if (body.startsWith("KILL")) return kill(body);
    if (!body.startsWith("SELECT * FROM held")) return ONE;
    return { chunks: chunks(server.arrival(params.get("query_id")!)), headers: TAGGED, cutAfterChunks: true };
  };
}

/** Eight results that hold every socket of the session, of the runs `run-0` to `run-7`. */
async function holdEverySocket(first?: CallContext): Promise<ResultSource[]> {
  const answers = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      execute(`SELECT * FROM held -- ${index}`, { runId: `run-${index}` }, index === 0 ? first : undefined),
    ),
  );
  return answers.map(sourceOf);
}

/** Has every deadline of `ms` pass once `passed` settles, and no other. The one who calls it restores it. */
function deadlinePasses(ms: number, passed: Promise<unknown>) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  return spyOn(AbortSignal, "timeout").mockImplementation((asked) => {
    if (asked !== ms) return timeout(asked);
    const deadline = new AbortController();
    void passed.then(() => deadline.abort(new DOMException("late", "TimeoutError")));
    return deadline.signal;
  });
}

/** Answers `statement` with `reply`, and refuses a KILL, as the server does to a user without the right to it. */
function refusingKills(statement: string, reply: () => HttpReply): void {
  const refused: HttpReply = { status: 500, exceptionCode: 497, body: "Code: 497. DB::Exception: no" };
  server.replyFor = ({ body }) => (body === statement ? reply() : body.startsWith("KILL") ? refused : ONE);
}

function execute(
  statement: string,
  extra: Partial<ExecuteRequest> = {},
  ctx: CallContext = callContext(),
): Promise<ExecuteAnswer> {
  return provider.console.execute(handle, { statement, page: { unlimited: true }, ...extra }, ctx);
}

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0] as ResultSource;

function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
  return pumpPage(
    sourceOf(answer),
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );
}

const PULL: BatchLimit = { maxRows: 100_000, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes };

/** What `call` failed with: its record's kind and its message. */
async function failureOf(call: Promise<unknown>): Promise<{ kind: string; message: string }> {
  try {
    await call;
  } catch (error) {
    const found = (error as { [PROVIDER_ERROR_KEY]?: ProviderErrorRecord })[PROVIDER_ERROR_KEY];
    return { kind: found?.kind ?? "none", message: (error as Error).message };
  }
  throw new Error("the call did not fail");
}

/** Pulls `source` to its last row. */
async function drain(source: ResultSource): Promise<void> {
  while (!(await source.next(PULL)).done);
}

const kills = (): string[] => server.received.map(({ body }) => body).filter((body) => body.startsWith("KILL"));

/** The server query id `statement` was sent under. */
const queryIdOf = (statement: string): string =>
  server.received.find(({ body }) => body === statement)?.params.get("query_id") ?? "";

/** The next statement of the session is answered, so nothing of the one before is left on its sockets. */
async function sessionWorks(): Promise<void> {
  expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([["1"]]);
}

describe("a large result", () => {
  test("is answered before its end, the server waits with the rest, and every row comes in its order", async () => {
    answering("SELECT * FROM big", () => large());
    const answer = await execute("SELECT * FROM big");
    const source = sourceOf(answer);
    expect(source.columns).toEqual([
      { name: "n", type: "UInt32" },
      { name: "body", type: "String" },
    ]);
    expect([source.rowCount, source.runsWhole]).toEqual([undefined, undefined]);
    expect(answer.pageApplied).toBe(false);

    let rows = 0;
    for (let done = false; !done;) {
      const batch = await source.next(PULL);
      for (const row of batch.rows) {
        if (row[0] !== rows || row[1] !== BODY) throw new Error(`row ${rows} is ${JSON.stringify(row)}`);
        rows += 1;
      }
      // The buffers of a loopback connection take a few megabytes, never the 60 of the result.
      if (rows < 10_000) expect(written * 100).toBeLessThan(MANY / 2);
      done = batch.done;
    }

    expect(rows).toBe(MANY);
    expect(await source.close()).toEqual({ rowCount: MANY });
    expect(kills()).toEqual([]);
    await sessionWorks();
  });

  test("one that ends before the first part is full is answered whole, its count with it", async () => {
    answering("SELECT * FROM small", () => large(500));
    const source = sourceOf(await execute("SELECT * FROM small"));

    expect([source.rowCount, source.runsWhole]).toEqual([500, true]);
    expect((await source.next(PULL)).rows).toHaveLength(500);
    expect(await source.close()).toBeUndefined();
  });

  test("a read is ended at the close: its connection is closed and its query killed by its own id", async () => {
    const statement = "/* a page */ (SELECT * FROM big)";
    answering(statement, () => large());
    const letGo = server.letGo();

    const page = await pageOf(await execute(statement), 10);

    expect([page.rows.length, page.end, page.sourceEnd]).toEqual([10, "row-limit", {}]);
    expect(await letGo).toBe(statement);
    expect(kills()).toEqual([`KILL QUERY WHERE query_id = '${queryIdOf(statement)}' ASYNC`]);
    await sessionWorks();
  });

  test("any other statement is read to its end at the close, which states its count, and nothing kills it", async () => {
    answering("EXPLAIN SELECT 1", () => large(50_000));
    const answer = await execute("EXPLAIN SELECT 1");

    expect(sourceOf(answer).runsWhole).toBe(true);
    expect((await pageOf(answer, 10)).sourceEnd).toEqual({ rowCount: 50_000 });
    expect(written).toBe(500);
    expect(kills()).toEqual([]);
    await sessionWorks();
  });

  test.each([
    { statement: "SELECT * FROM lists", rows: 3, shown: 10, end: { rowCount: 3 } },
    { statement: "SELECT * FROM lists", rows: MANY, shown: 2, end: {} },
    { statement: "EXPLAIN SELECT 1", rows: 3, shown: 1, end: { rowCount: 3 } },
  ])(
    "says at the close that lists of a row it answered are text: $statement, $shown of $rows rows",
    async ({ statement, rows, shown, end }) => {
      const items = `[${"1, ".repeat(ROW_MAX_PARTS)}${" ".repeat(BATCH_MAX_BYTES)}2]`;
      function* lists(): Generator<string> {
        yield '{"meta":[{"name":"n","type":"UInt32"},{"name":"items","type":"Array(UInt8)"}],"data":[[1, [1, 2]],[2, ';
        for (let at = 0; at < items.length; at += 65_536) yield items.slice(at, at + 65_536);
        yield "]";
        for (let n = 3; n <= rows; n += 1) yield `,[${n}, []]`;
        yield `],"rows":${rows}}`;
      }
      answering(statement, () => ({ chunks: lists(), headers: TAGGED }));

      const page = await pageOf(await execute(statement), shown);

      expect(page.rows.map((row) => row.map((cell) => (cell === items ? "items" : cell)))).toEqual(
        [
          [1, [1, 2]],
          [2, "items"],
          [3, []],
        ].slice(0, shown),
      );
      expect(page.sourceEnd).toEqual(shown > 1 ? { ...end, warnings: [staysTextWarning(["items"])] } : end);
    },
  );

  test("a KILL the server refuses at the close is no failure of the page", async () => {
    refusingKills("SELECT * FROM big", () => large());

    expect((await pageOf(await execute("SELECT * FROM big"), 10)).rows).toHaveLength(10);
    expect(kills()).toHaveLength(1);
  });

  test("a KILL that hangs at the close holds the page for two seconds at most, not for a cancel's ten", async () => {
    expect(STATEMENT_END_DEADLINE_MS).toBe(2_000);
    holding(() => ({ behaviour: "hang" }));
    const deadline = deadlinePasses(STATEMENT_END_DEADLINE_MS, server.arrival("ASYNC"));
    try {
      expect((await pageOf(await execute("SELECT * FROM held"), 10)).rows).toHaveLength(10);
      expect(kills()).toHaveLength(1);
    } finally {
      deadline.mockRestore();
    }
  });

  test("a page ends its statement although eight answers and a statement in line want its socket", async () => {
    holding();
    const waiting = await holdEverySocket();
    const ninth = execute("SELECT * FROM held -- 8");
    // The ninth stands in line once what was called above has run.
    await new Promise((resolve) => setImmediate(resolve));

    expect(await waiting[0]!.close()).toEqual({});

    expect(kills()).toEqual([`KILL QUERY WHERE query_id = '${queryIdOf("SELECT * FROM held -- 0")}' ASYNC`]);
    await Promise.all([...waiting.slice(1), sourceOf(await ninth)].map((source) => source.close()));
    await sessionWorks();
  });

  test("a row past its bound fails the pull, and its statement is killed", async () => {
    function* chunks(): Generator<string> {
      yield* rowsText(5_000);
      yield ',\n\t\t[5000, "';
      for (let mib = 0; mib < 40; mib += 1) yield "x".repeat(1024 * 1024);
    }
    answering("SELECT * FROM wide", () => ({ chunks: chunks(), headers: TAGGED }));
    const letGo = server.letGo();
    const answer = await execute("SELECT * FROM wide");

    expect(await failureOf(pageOf(answer))).toEqual({ kind: "database", message: ROW_TOO_LARGE });

    expect(await letGo).toBe("SELECT * FROM wide");
    expect(kills()).toEqual([`KILL QUERY WHERE query_id = '${queryIdOf("SELECT * FROM wide")}' ASYNC`]);
    await sessionWorks();
  });

  test("a failure told in the envelope is the statement's, never a complete result", async () => {
    function* chunks(): Generator<string> {
      yield* rowsText(20_000);
      yield `\n\t],\n\n\t"rows": 20000,\n\n\t"exception": ${JSON.stringify(`${BOOM} (version 24.8.14.39 (official build))`)}\n}\n`;
    }
    answering("SELECT throwIf(n = 20000)", () => ({ chunks: chunks() }));

    expect(await failureOf(pageOf(await execute("SELECT throwIf(n = 20000)")))).toEqual({
      kind: "query",
      message: BOOM,
    });
    await sessionWorks();
  });
});

describe("a failure in the middle of the rows", () => {
  test("before the first part is full it is the statement's, whole and in the server's words", async () => {
    answering("SELECT throwIf(n = 500)", () => failed(500));

    expect(await failureOf(execute("SELECT throwIf(n = 500)"))).toEqual({ kind: "query", message: BOOM });
    await sessionWorks();
  });

  test("after it the pull fails with it, and the close neither tells it again nor kills what has ended", async () => {
    answering("SELECT throwIf(n = 20000)", () => failed(20_000));
    const source = sourceOf(await execute("SELECT throwIf(n = 20000)"));

    expect(await failureOf(drain(source))).toEqual({ kind: "query", message: BOOM });
    expect(await source.close()).toEqual({});
    expect(kills()).toEqual([]);
    await sessionWorks();
  });

  test("of a statement that is read to its end the close tells it", async () => {
    answering("CHECK TABLE big", () => failed(20_000));
    const answer = await execute("CHECK TABLE big");

    expect(await failureOf(pageOf(answer, 10))).toEqual({ kind: "query", message: BOOM });
    await sessionWorks();
  });

  test("a connection lost without a trailer is told as the cut it is", async () => {
    answering("SELECT * FROM big", () => ({ chunks: rowsText(20_000), headers: TAGGED, cutAfterChunks: true }));

    expect(await failureOf(pageOf(await execute("SELECT * FROM big")))).toEqual({
      kind: "database",
      message: "ClickHouse request failed: The server ended the response before it was complete",
    });
  });

  test("a cut after a wait of a few seconds is told as the cut alone, and one of six names it", async () => {
    const clock = spyOn(performance, "now");
    try {
      for (const [seconds, named] of [
        [4, false],
        [6, true],
      ] as const) {
        clock.mockRestore();
        answering("SELECT * FROM big", () => ({ chunks: rowsText(20_000), headers: TAGGED, cutAfterChunks: true }));
        // oxlint-disable-next-line no-await-in-loop -- one answer after the other, under one clock.
        const answer = await execute("SELECT * FROM big");
        const later = performance.now() + seconds * 1000;
        spyOn(performance, "now").mockImplementation(() => later);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { message } = await failureOf(pageOf(answer));
        expect(message.includes(`had waited here for ${seconds} s`)).toBe(named);
      }
    } finally {
      spyOn(performance, "now").mockRestore();
    }
  });

  test("a cut after a long wait names the wait, and the server's setting that ended it", async () => {
    const clock = spyOn(performance, "now");
    try {
      answering("SELECT * FROM big", () => ({ chunks: rowsText(20_000), headers: TAGGED, cutAfterChunks: true }));
      const answer = await execute("SELECT * FROM big");
      const later = performance.now() + 33_000;
      clock.mockImplementation(() => later);

      const { kind, message } = await failureOf(pageOf(answer));

      expect(kind).toBe("database");
      expect(message).toStartWith(
        "ClickHouse request failed: The server ended the response before it was complete. Its rows had waited here for 33 s",
      );
      expect(message).toContain("http_send_timeout");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("a run stopped while its rows wait", () => {
  /** A result that goes on until a KILL arrives, and then ends as the server ends a cancelled one. */
  function untilKilled(statement: string): void {
    const killed = server.arrival("KILL");
    async function* chunks(): AsyncGenerator<string> {
      yield* rowsText(20_000);
      await killed;
      yield trailer(CANCELLED);
    }
    // The KILL is answered once the statement has ended, which it cannot before its rows are taken.
    answering(statement, () => ({ chunks: chunks(), headers: TAGGED, cutAfterChunks: true }));
  }

  test("a cancel reads the rest to nobody, and the next pull is told of the cancel", async () => {
    untilKilled("SELECT * FROM big");
    const source = sourceOf(await execute("SELECT * FROM big", { runId: "run-1" }));

    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect(await failureOf(source.next(PULL))).toEqual({ kind: "cancelled", message: CANCELLED });
    expect(await source.close()).toEqual({});

    expect(kills()).toEqual([`KILL QUERY WHERE query_id = '${queryIdOf("SELECT * FROM big")}' SYNC`]);
    // Forgotten with its close: a cancel after it sends nothing, and answers the one KILL's outcome.
    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect(kills()).toHaveLength(1);
    await sessionWorks();
  });

  test("the caller's abort does the same, and a close right after it has nothing to tell", async () => {
    untilKilled("SELECT * FROM big");
    const caller = new AbortController();
    const source = sourceOf(await execute("SELECT * FROM big", { runId: "run-2" }, callContext(caller.signal)));

    caller.abort();

    expect(await source.close()).toEqual({});
    expect(kills()).toHaveLength(1);
    await sessionWorks();
  });

  test("a cancel the server refuses lets go of a read, before its first rows came or after", async () => {
    for (const asked of ["before", "after"] as const) {
      const killed = server.arrival("KILL");
      async function* chunks(): AsyncGenerator<string> {
        if (asked === "before") await killed;
        yield* rowsText(MANY);
      }
      written = 0;
      refusingKills("SELECT * FROM big", () => ({ chunks: chunks(), headers: TAGGED }));
      const letGo = server.letGo();
      const executed = execute("SELECT * FROM big", { runId: asked });
      // oxlint-disable-next-line no-await-in-loop -- one run after the other, over one session.
      await (asked === "before" ? server.arrival("SELECT * FROM big") : executed);

      const cancelled = provider.console.cancel?.(handle, { runId: asked }, callContext());

      expect(await cancelled).toEqual({ cancelled: false });
      // Before them the call itself fails, unless they came first.
      const pulled = executed.then(async (answer) => {
        const source = sourceOf(answer);
        try {
          return await source.next(PULL);
        } finally {
          expect(await source.close()).toEqual({});
        }
      });
      expect((await failureOf(pulled)).message).toBe("ClickHouse request failed: The request was cancelled");
      expect(await letGo).toBe("SELECT * FROM big");
      expect(written).toBeLessThan(MANY / 100);
    }
    await sessionWorks();
  });

  test("a cancel the server refuses leaves any other statement to be read to its end", async () => {
    refusingKills("EXPLAIN SELECT 1", () => large(50_000));
    const source = sourceOf(await execute("EXPLAIN SELECT 1", { runId: "run-1" }));

    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });

    expect(await source.close()).toEqual({});
    expect(written).toBe(500);
    await sessionWorks();
  });

  test("a cancel is sent although eight answers hold every socket of the session", async () => {
    holding();
    const waiting = await holdEverySocket();

    expect(await provider.console.cancel?.(handle, { runId: "run-0" }, callContext())).toEqual({ cancelled: true });

    expect(await failureOf(waiting[0]!.next(PULL))).toEqual({ kind: "cancelled", message: CANCELLED });
    await Promise.all(waiting.map((source) => source.close()));
    await sessionWorks();
  });

  test("the caller's abort is as well", async () => {
    holding();
    const caller = new AbortController();
    const waiting = await holdEverySocket(callContext(caller.signal));

    caller.abort();

    expect((await failureOf(waiting[0]!.next(PULL))).message).toMatch(/cancelled/);
    expect(kills()).toHaveLength(1);
    await Promise.all(waiting.map((source) => source.close()));
    await sessionWorks();
  });

  test("a page ends its statement while three cancels hang", async () => {
    holding((kill) => (kill.endsWith(" SYNC") ? { behaviour: "hang" } : KILLED));
    const waiting = await holdEverySocket();
    const patience = new AbortController();
    const hanging = [1, 2, 3].map((index) => {
      const arrived = server.arrival(queryIdOf(`SELECT * FROM held -- ${index}`));
      const answer = provider.console.cancel?.(handle, { runId: `run-${index}` }, callContext(patience.signal));
      return { arrived, answer };
    });
    await Promise.all(hanging.map(({ arrived }) => arrived));

    await waiting[0]!.close();

    expect(kills().filter((kill) => kill.endsWith("ASYNC"))).toHaveLength(1);
    patience.abort();
    expect(await Promise.all(hanging.map(({ answer }) => answer))).toEqual(Array(3).fill({ cancelled: false }));
    await Promise.all(waiting.slice(1).map((source) => source.close()));
    await sessionWorks();
  });

  test("a run its caller did not name is stopped by the abort like any other, before its first rows and after", async () => {
    const first = Promise.withResolvers<void>();
    async function* nothingYet(killed: Promise<unknown>): AsyncGenerator<string> {
      yield HEAD;
      first.resolve();
      await killed;
      yield trailer(CANCELLED);
    }
    holding();
    const { replyFor } = server;
    server.replyFor = (request) =>
      request.body === "SELECT slow"
        ? { chunks: nothingYet(server.arrival(request.params.get("query_id")!)), headers: TAGGED, cutAfterChunks: true }
        : replyFor(request);
    const [before, after] = [new AbortController(), new AbortController()];
    const computing = failureOf(execute("SELECT slow", {}, callContext(before.signal)));
    const source = sourceOf(await execute("SELECT * FROM held", {}, callContext(after.signal)));
    await first.promise;

    before.abort();
    after.abort();

    expect((await computing).message).toMatch(/cancelled/);
    expect((await failureOf(source.next(PULL))).message).toMatch(/cancelled/);
    expect(await source.close()).toEqual({});
    const ids = ["SELECT slow", "SELECT * FROM held"].map(queryIdOf);
    expect(ids[0]).not.toBe(ids[1]);
    expect(kills().toSorted()).toEqual(ids.map((id) => `KILL QUERY WHERE query_id = '${id}' SYNC`).toSorted());
    await sessionWorks();
  });

  test("a cancel whose KILL finds nothing keeps a read in line for a socket from being sent", async () => {
    holding((kill) => (kill.endsWith(" SYNC") ? writeReply("0") : KILLED));
    const waiting = await holdEverySocket();
    const queued = failureOf(execute("SELECT 'in line'", { runId: "read" }));

    expect(await provider.console.cancel?.(handle, { runId: "read" }, callContext())).toEqual({ cancelled: false });

    expect((await queued).message).toBe("ClickHouse request failed: The request was cancelled");
    await Promise.all(waiting.map((source) => source.close()));
    await sessionWorks();
    expect(server.received.map(({ body }) => body)).not.toContain("SELECT 'in line'");
  });

  test("the caller's abort keeps any statement in line for one from being sent", async () => {
    holding((kill) => (kill.endsWith(" SYNC") ? writeReply("0") : KILLED));
    const waiting = await holdEverySocket();
    const caller = new AbortController();
    const queued = failureOf(execute("INSERT INTO t SELECT 1", { runId: "insert" }, callContext(caller.signal)));

    caller.abort();

    expect((await queued).message).toMatch(/cancelled/);
    await Promise.all(waiting.map((source) => source.close()));
    await sessionWorks();
    expect(server.received.map(({ body }) => body)).not.toContain("INSERT INTO t SELECT 1");
  });

  test.each(["INSERT INTO t SELECT number FROM numbers(7)", "WITH 7 AS n INSERT INTO t SELECT number FROM numbers(n)"])(
    "a write that a cancel did not stop is told by its own answer, and not as cancelled: %s",
    async (insert) => {
      for (const [why, kill] of [
        ["nothing matched, since the server had not registered it yet", writeReply("0")],
        ["the user has no right to a KILL", DENIED()],
      ] as const) {
        const answered = Promise.withResolvers<void>();
        async function* onceAsked(): AsyncGenerator<string> {
          await answered.promise;
          yield "";
        }
        const written = { ...writeReply("7"), chunks: onceAsked() };
        server.replyFor = ({ body }) => (body.startsWith("KILL") ? kill : body === insert ? written : ONE);
        const sent = server.arrival(insert);
        const executed = execute(insert, { runId: "insert" });
        // oxlint-disable-next-line no-await-in-loop -- one run after the other, over one session.
        await sent;

        expect(await provider.console.cancel?.(handle, { runId: "insert" }, callContext()), why).toEqual({
          cancelled: false,
        });
        answered.resolve();

        const source = sourceOf(await executed);
        expect(source.rowCount, why).toBe(7);
        await source.close();
      }
      await sessionWorks();
    },
  );

  test("a KILL that found nothing takes nothing from a read that ended before it said so", async () => {
    const said = Promise.withResolvers<void>();
    async function* late(): AsyncGenerator<string> {
      await said.promise;
      yield "";
    }
    const asked = server.arrival("KILL");
    async function* afterTheKill(): AsyncGenerator<string> {
      await asked;
      yield* whole(100);
    }
    server.replyFor = ({ body }) =>
      body.startsWith("KILL") ? { ...writeReply("0"), chunks: late() } : { chunks: afterTheKill(), headers: TAGGED };
    const sent = server.arrival("SELECT * FROM small");
    const executed = execute("SELECT * FROM small", { runId: "run-1" });
    await sent;

    const cancelled = provider.console.cancel?.(handle, { runId: "run-1" }, callContext());
    const answer = await executed;
    said.resolve();

    expect(await cancelled).toEqual({ cancelled: false });
    expect((await pageOf(answer)).rows).toHaveLength(100);
    server.replyFor = () => ONE;
    await sessionWorks();
  });

  test("the abort of a call whose run has ended stops no later run of the same name", async () => {
    holding();
    const caller = new AbortController();
    await pageOf(await execute("SELECT 1", { runId: "run-1" }, callContext(caller.signal)));
    const source = sourceOf(await execute("SELECT * FROM held", { runId: "run-1" }));

    caller.abort();

    expect((await source.next(PULL)).rows.length).toBeGreaterThan(0);
    expect(kills()).toEqual([]);
    await source.close();
  });

  test("a deadline that passes while the rows wait ends them, and the pull says so", async () => {
    answering("SELECT * FROM big", () => large());
    const deadline = new AbortController();
    const letGo = server.letGo();
    const source = sourceOf(await execute("SELECT * FROM big", {}, callContext(deadline.signal)));

    deadline.abort(new DOMException("late", "TimeoutError"));

    expect(await letGo).toBe("SELECT * FROM big");
    // The rows that had come are answered still.
    expect((await failureOf(drain(source))).kind).toBe("timeout");
    expect(await source.close()).toEqual({});
  });

  test("a session's close kills the reads that still run, and no other statement", async () => {
    holding();
    const { replyFor } = server;
    const slow = ["SELECT slow", "INSERT INTO t SELECT 1", "WITH 1 AS a INSERT INTO t SELECT a"];
    server.replyFor = (request) => {
      if (slow.includes(request.body)) return { behaviour: "hang" };
      return request.body === "EXPLAIN SELECT 1" ? large() : replyFor(request);
    };
    const arrived = slow.map((statement) => server.arrival(statement));
    const computing = slow.map((statement) => failureOf(execute(statement)));
    await Promise.all([
      execute("SELECT * FROM held -- 0"),
      execute("SELECT * FROM held -- 1", { runId: "run-1" }),
      execute("EXPLAIN SELECT 1"),
      ...arrived,
    ]);

    await provider.close(handle, callContext());

    for (const { message } of await Promise.all(computing)) expect(message).toContain("The connection was closed");
    const ids = ["SELECT * FROM held -- 0", "SELECT * FROM held -- 1", "SELECT slow"].map(queryIdOf);
    expect(kills().toSorted()).toEqual(ids.map((id) => `KILL QUERY WHERE query_id = '${id}' ASYNC`).toSorted());
  });

  test("it lets go of their answers first, since the server answers no KILL of one whose rows wait", async () => {
    const letGo = server.letGo();
    async function* onceLetGo(): AsyncGenerator<string> {
      await letGo;
      yield KILLED.body!;
    }
    server.replyFor = ({ body }) => (body.startsWith("KILL") ? { chunks: onceLetGo() } : large());
    await execute("SELECT * FROM big");
    const deadline = deadlinePasses(STATEMENT_END_DEADLINE_MS, new Promise(() => {}));
    try {
      await provider.close(handle, callContext());
    } finally {
      deadline.mockRestore();
    }

    expect(await letGo).toBe("SELECT * FROM big");
    expect(kills()).toHaveLength(1);
  });

  test("it does so while they hold every socket, and does not wait for a KILL that hangs", async () => {
    holding(() => ({ behaviour: "hang" }));
    const waiting = await holdEverySocket();
    // Four are sent at once, and the others stand in line behind them.
    const deadline = deadlinePasses(STATEMENT_END_DEADLINE_MS, server.arrivals("ASYNC", 4));
    try {
      await provider.close(handle, callContext());
    } finally {
      deadline.mockRestore();
    }

    expect(kills()).toHaveLength(4);
    expect((await failureOf(drain(waiting[0]!))).message).toContain("The connection was closed");
  });

  test("the KILL of an abort has a cancel's ten seconds", async () => {
    holding(() => ({ behaviour: "hang" }));
    const caller = new AbortController();
    const source = sourceOf(await execute("SELECT * FROM held", {}, callContext(caller.signal)));
    const deadline = deadlinePasses(CLEANUP_DEADLINE_MS, server.arrival("SYNC"));
    try {
      caller.abort();
      expect((await failureOf(source.next(PULL))).message).toMatch(/cancelled/);
      expect(deadline).toHaveBeenCalledWith(CLEANUP_DEADLINE_MS);
    } finally {
      deadline.mockRestore();
    }
    await source.close();
  });

  test("a session closed under them fails the pull and leaves the close nothing to tell", async () => {
    answering("SELECT * FROM big", () => large());
    const source = sourceOf(await execute("SELECT * FROM big"));

    await provider.close(handle, callContext());

    expect((await failureOf(drain(source))).message).toContain("The connection was closed");
    expect(await source.close()).toEqual({});
  });
});

describe("an answer that has to be read whole", () => {
  /** `mib` MiB of text. */
  function* text(mib: number): Generator<string> {
    for (let index = 0; index < mib * 16; index += 1) yield "0,1,2,3,4,5,6,7\n".repeat(4096);
  }

  test("a FORMAT of the statement's own is one text up to 16 MiB", async () => {
    answering("SELECT * FROM big FORMAT CSV", () => ({ chunks: text(16), format: "CSV", headers: TAGGED }));

    const [row] = (await pageOf(await execute("SELECT * FROM big FORMAT CSV"))).rows;

    expect(String(row?.[0])).toHaveLength(16 * 1024 * 1024);
  });

  test("a longer one is refused with what to do instead, and its query is killed", async () => {
    answering("SELECT * FROM big FORMAT CSV", () => ({ chunks: text(40), format: "CSV", headers: TAGGED }));
    const letGo = server.letGo();

    expect(await failureOf(execute("SELECT * FROM big FORMAT CSV"))).toEqual({
      kind: "database",
      message: OWN_FORMAT_TOO_LARGE,
    });
    await letGo;
    expect(kills()).toHaveLength(1);
    await sessionWorks();
  });

  test("of a statement that may write, one past its bound is read to its end first", async () => {
    let read = 0;
    function* chunks(): Generator<string> {
      for (const chunk of text(40)) {
        read += 1;
        yield chunk;
      }
    }
    answering("EXPLAIN SELECT 1 FORMAT CSV", () => ({ chunks: chunks(), format: "CSV", headers: TAGGED }));

    expect((await failureOf(execute("EXPLAIN SELECT 1 FORMAT CSV"))).message).toBe(OWN_FORMAT_TOO_LARGE);

    expect(read).toBe(40 * 16);
    expect(kills()).toEqual([]);
    await sessionWorks();
  });

  async function readContainers(): Promise<unknown> {
    if (provider.objects?.tree === undefined) throw new Error("the record serves no tree");
    return provider.objects.tree(handle, { action: "containers" }, callContext());
  }

  test("a read of the tree past 32 MiB is refused with what to ask for instead", async () => {
    server.replyFor = ({ body }: ReceivedRequest) => (body === "SELECT 1" ? ONE : large());
    const letGo = server.letGo();

    expect(await failureOf(readContainers())).toEqual({
      kind: "database",
      message: ANSWER_TOO_LARGE,
    });
    await letGo;
    await sessionWorks();
  });
});
