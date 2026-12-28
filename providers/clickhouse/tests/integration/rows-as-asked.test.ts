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
  encodedRowBytes,
  type ExecuteAnswer,
  type ExecuteRequest,
  PAGE_MAX_BYTES,
  type Page,
  type ProviderImpl,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, type ProviderErrorRecord } from "@libredb/provider-sdk/errors";
import { type ServedHandle, serve } from "@libredb/provider-sdk/testing";
import { ANSWER_TOO_LARGE } from "../../src/http-transport";
import record from "../../src/index";
import { OWN_FORMAT_TOO_LARGE } from "../../src/results";
import { type HttpReply, type HttpServer, type ReceivedRequest, startHttpServer } from "../helpers/http-server";
import { jsonReply } from "../helpers/scripted-server";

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

  test("a KILL the server refuses at the close is no failure of the page", async () => {
    refusingKills("SELECT * FROM big", () => large());

    expect((await pageOf(await execute("SELECT * FROM big"), 10)).rows).toHaveLength(10);
    expect(kills()).toHaveLength(1);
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
      const source = sourceOf(await executed);
      expect((await failureOf(source.next(PULL))).message).toBe("ClickHouse request failed: The request was cancelled");
      expect(await letGo).toBe("SELECT * FROM big");
      expect(await source.close()).toEqual({});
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
    answering("SELECT * FROM big", () => large());
    const waiting = await Promise.all(
      Array.from({ length: 8 }, (_, index) => execute("SELECT * FROM big", { runId: `run-${index}` })),
    );

    expect(await provider.console.cancel?.(handle, { runId: "run-0" }, callContext())).toEqual({ cancelled: true });
    await Promise.all(waiting.map((answer) => sourceOf(answer).close()));
    await sessionWorks();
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
