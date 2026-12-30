/**
 * A result read from the coordinator as Studio asks for it, over the package's own transport and a loopback listener
 * (tests/helpers/http-server.ts) that writes a page no faster than its socket is read: how much of a large result is
 * taken, what the close of a page that is full early does to its statement, and what only the end of a large result
 * tells. The calls are the served record's, so every batch and every close is read as Studio's host reads it.
 *
 * A result that ends within its first part is answered whole, which the package's other tests hold, and
 * tests/unit/statement-answer.test.ts cuts every kind of page at every byte.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  defineProvider,
  encodedRowBytes,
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
  type RowBatch,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { openHttpTransport } from "../../src/http-transport";
import { TRINO_ACTIVE_QUERY_SQL } from "../../src/introspect";
import { TRINO_FUNCTIONS } from "../../src/overlay";
import { trinoProviderImpl } from "../../src/provider";
import { loopbackEgress } from "../helpers/egress";
import { fetchHandlerServer, type FetchHandlerServer, type ReceivedInit } from "../helpers/http-server";

const HOST = "trino.test";
const MIB = 1_048_576;
/** Rows of about 1 KiB on the wire: 256 of them are the first part. */
const FILLER = "x".repeat(1000);
/** As many of those rows as a page of 8 MiB holds, which no loopback socket takes unread. */
const MANY = 8192;

/** One page of a scripted statement: its rows as text, made a piece at a time as the socket takes them, and the rest. */
interface ScriptedPage {
  readonly rows?: () => Iterable<string>;
  /** The members after the rows. */
  readonly after?: Record<string, unknown>;
  /** Whether nothing comes after the rows, not even the end of the body. */
  readonly stalls?: true;
}

/** What the scripted coordinator answers a statement with. */
type Script = readonly ScriptedPage[];

/** Rows `from` to `to`, each its number and the filler, in pieces of 64 rows. */
function numbered(from: number, to: number, filler = FILLER): () => Iterable<string> {
  return function* () {
    for (let at = from; at <= to; at += 64) {
      const rows: string[] = [];
      for (let n = at; n <= Math.min(to, at + 63); n += 1) rows.push(`${n === from ? "" : ","}[${n},"${filler}"]`);
      yield rows.join("");
    }
  };
}

const COLUMNS = '[{"name":"n","type":"bigint"},{"name":"body","type":"varchar"}]';
const STATS = { state: "RUNNING", elapsedTimeMillis: 7 };
const WARNING = (name: string, message: string) => ({ warningCode: { code: 1, name }, message });

let server: FetchHandlerServer;
let scripts: Map<string, Script>;
/** What the coordinator waits for before it answers a request, by the name `requests` has for it. */
let holds: Map<string, Promise<void>>;
/** Called with each request as it comes. */
let onRequest: (request: string) => void;
/** Every request as `<method> <what>`: a page as `<statement>#<page>`, a cancel as its statement. */
let requests: string[];
/** The bytes of rows the coordinator has written of each statement. */
let written: Map<string, number>;
/** The statements a DELETE ended, whose next page is then the engine's own failure. */
let canceled: Set<string>;
const cleanups: (() => Promise<unknown>)[] = [];

function pageOfScript(origin: string, statement: string, script: Script, at: number): Response {
  const id = encodeURIComponent(statement);
  const page = script[at]!;
  const next = at + 1 < script.length ? `"nextUri":"${origin}/v1/statement/executing/${id}/slug/${at + 1}",` : "";
  const text = function* (): Iterable<string> {
    yield `{"id":"${id}",${next}"columns":${COLUMNS}`;
    if (page.rows !== undefined) {
      yield ',"data":[';
      yield* page.rows();
      if (page.stalls) return;
      yield "]";
    }
    yield `,"stats":${JSON.stringify(STATS)}`;
    for (const [name, value] of Object.entries(page.after ?? {})) yield `,"${name}":${JSON.stringify(value)}`;
    yield "}";
  };
  const pieces = text()[Symbol.iterator]();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const { done, value } = pieces.next();
        if (done) {
          if (page.stalls) return new Promise<void>(() => {});
          controller.close();
          return;
        }
        const bytes = Buffer.from(value);
        written.set(statement, (written.get(statement) ?? 0) + bytes.length);
        controller.enqueue(bytes);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { headers: { "content-type": "application/json" } });
}

/** The coordinator: a submission answers the first page, a link the page it names, and a cancel 204. */
function coordinator(url: string, init: ReceivedInit): Response | Promise<Response> {
  const { origin, pathname } = new URL(url);
  const parts = pathname.split("/");
  if (init.method === "DELETE") {
    // The id is an encoded text, which the client encodes once more to put it into a path.
    const statement = decodeURIComponent(decodeURIComponent(parts[3]!));
    canceled.add(statement);
    return arrived(`DELETE ${statement}`, () => new Response(null, { status: 204 }));
  }
  const statement = init.method === "POST" ? (init.body ?? "") : decodeURIComponent(parts[4]!);
  const at = init.method === "POST" ? 0 : Number(parts[6]);
  return arrived(`${init.method} ${statement}#${at}`, () => pageAnswer(origin, statement, at));
}

/** Notes `request`, and answers it with `answer` once nothing holds it. */
function arrived(request: string, answer: () => Response): Response | Promise<Response> {
  requests.push(request);
  onRequest(request);
  const held = holds.get(request);
  return held === undefined ? answer() : held.then(answer);
}

function pageAnswer(origin: string, statement: string, at: number): Response {
  if (statement === REFUSED) return new Response("x".repeat(2 * MIB), { status: 400 });
  const script = scripts.get(statement);
  if (script === undefined) return pageOfScript(origin, statement, [{ rows: () => ['[1,"one"]'] }], 0);
  if (canceled.has(statement)) {
    const error = { message: "Query was canceled", errorName: "USER_CANCELED", errorType: "USER_ERROR" };
    return pageOfScript(origin, statement, [{ after: { error } }], 0);
  }
  return pageOfScript(origin, statement, script, at);
}

beforeEach(async () => {
  scripts = new Map();
  holds = new Map();
  onRequest = () => {};
  requests = [];
  written = new Map();
  canceled = new Set();
  server = await fetchHandlerServer(coordinator);
  cleanups.push(() => server.close());
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
    await cleanup();
  }
});

function callContext(signal: AbortSignal = AbortSignal.timeout(60_000)): CallContext {
  return { deadline: Date.now() + 60_000, signal, env: { get: () => undefined }, socketEgress: loopbackEgress() };
}

/** The served record's calls on one open session, the requests of the open forgotten. */
async function opened() {
  const provider = serve(defineProvider(manifest, trinoProviderImpl(openHttpTransport), TRINO_FUNCTIONS));
  const context: OpenContext = {
    ...callContext(),
    engine: "trino",
    connectionId: "trino-1",
    connection: { host: HOST, port: server.port, user: "libredb" },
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
  return {
    execute: (
      statement: string,
      request: Partial<ExecuteRequest> = {},
      ctx: CallContext = callContext(),
    ): Promise<ExecuteAnswer> =>
      provider.console.execute(handle, { statement, page: { unlimited: true }, ...request }, ctx),
    cancel: (runId: string) => provider.console.cancel?.(handle, { runId }, callContext()),
    sessions: () => provider.monitoring?.panel?.(handle, { panel: "activeSessions", limit: 10 }, callContext()),
    close,
  };
}

/** One page of the answer's result, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER, ctx = callContext()): Promise<Page> {
  return pumpPage(
    answer.results[0] as ResultSource,
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    ctx,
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

/** What the sessions panel sends. */
const ACTIVE = `${TRINO_ACTIVE_QUERY_SQL} LIMIT 10`;

/** A statement refused with HTTP 400 and a text of 2 MiB. */
const REFUSED = "SELECT refused";

const LARGE = "SELECT n, body FROM large";
const largeScript = (after: Record<string, unknown> = {}): Script => [
  {},
  { rows: numbered(1, MANY), after },
  { rows: numbered(MANY + 1, MANY + 100) },
  { after },
];

/** Settles once the coordinator has `request`. Called before what sends it. */
function arrivalOf(request: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const before = onRequest;
  onRequest = (seen) => {
    before(seen);
    if (seen === request) resolve();
  };
  return promise;
}

/** The clock moved on by what the answer is set to, until the test ends. */
function movedClock(later: number): { later: number } {
  const moved = { later };
  const now = performance.now.bind(performance);
  const clock = spyOn(performance, "now").mockImplementation(() => now() + moved.later);
  cleanups.push(async () => clock.mockRestore());
  return moved;
}

describe("a large result", () => {
  test("is answered with its first part, and the coordinator keeps the rest", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();

    const answer = await execute(LARGE);

    expect(answer.results[0]?.columns).toEqual([
      { name: "n", type: "bigint" },
      { name: "body", type: "varchar" },
    ]);
    expect(answer.results[0]?.rowCount).toBeUndefined();
    expect(answer.results[0]?.runsWhole).toBeUndefined();
    // The page that holds the rows is on its way, and nobody asked for the one after it.
    expect(requests).toEqual([`POST ${LARGE}#0`, `GET ${LARGE}#1`]);
    await answer.results[0]?.close();
    expect(written.get(LARGE)).toBeLessThan(MANY * 1000);
  });

  test("is read once and in its order over all its pages, and its close says the count", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE));

    expect(page.end).toBe("done");
    expect(page.rows.map(([n]) => n)).toEqual(Array.from({ length: MANY + 100 }, (_, at) => at + 1));
    expect(page.rows.every(([, body]) => body === FILLER)).toBe(true);
    expect(page.sourceEnd).toEqual({ rowCount: MANY + 100 });
    expect(requests).toEqual([`POST ${LARGE}#0`, `GET ${LARGE}#1`, `GET ${LARGE}#2`, `GET ${LARGE}#3`]);
  });

  test("of many small rows is one too", async () => {
    scripts.set(LARGE, [{ rows: numbered(1, ROW_QUEUE_ROWS + 1, "") }]);
    const { execute } = await opened();

    const answer = await execute(LARGE);

    expect(answer.results[0]?.rowCount).toBeUndefined();
    expect((await pageOf(answer)).sourceEnd).toEqual({ rowCount: ROW_QUEUE_ROWS + 1 });
  });

  test("states the time until its first part came", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();
    const clock = movedClock(0);
    onRequest = () => {
      clock.later += 40_000;
    };

    const { executionTimeMs } = await execute(LARGE);

    expect(Math.floor(executionTimeMs! / 10_000)).toBe(8);
  });

  test("says with its close the warnings that came after the answer, and none again", async () => {
    const early = WARNING("EARLY", "said before the rows");
    const late = WARNING("LATE", "said after the rows");
    scripts.set(LARGE, [{ after: { warnings: [early] } }, ...largeScript({ warnings: [early, late] })]);
    const { execute } = await opened();

    const answer = await execute(LARGE);

    expect(answer.warnings).toEqual([{ message: "said before the rows" }]);
    expect((await pageOf(answer)).sourceEnd).toEqual({
      rowCount: MANY + 100,
      warnings: [{ message: "said after the rows" }],
    });
  });

  test("a result just under the first part is answered whole, with its count", async () => {
    const rows = Math.floor(ROW_QUEUE_BYTES / 1100);
    scripts.set(LARGE, [{ rows: numbered(1, rows) }, {}]);
    const { execute } = await opened();

    const answer = await execute(LARGE);

    expect(answer.results[0]?.rowCount).toBe(rows);
    expect(answer.results[0]?.runsWhole).toBe(true);
    expect((await pageOf(answer)).sourceEnd).toBeUndefined();
  });
});

describe("a page that is full early", () => {
  test("ends a statement that only reads on the cluster, once, and asks for no other page", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE), 10);

    expect(page.rows).toHaveLength(10);
    expect(page.end).toBe("row-limit");
    // Its count is not known: the rows that were left are not counted.
    expect(page.sourceEnd).toEqual({});
    expect(requests).toEqual([`POST ${LARGE}#0`, `GET ${LARGE}#1`, `DELETE ${LARGE}`]);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test.each([
    "EXPLAIN ANALYZE INSERT INTO t SELECT * FROM large",
    "execute immediate 'SELECT * FROM large'",
    "SELECT * FROM TABLE(pg.system.query(query => 'UPDATE t SET a = 1 RETURNING *'))",
    'SELECT * FROM TABLE(pg."system"."query"("query" => \'SELECT write_and_answer()\'))',
    "SELECT * FROM TABLE(es.system.raw_query(index => 'i', query => '{}'))",
    "SELECT * FROM TABLE(ms.system.procedure('EXEC dbo.archive_and_list'))",
  ])("reads one that may write to its end and keeps none of its rows: %s", async (statement) => {
    scripts.set(statement, largeScript());
    const { execute } = await opened();

    const answer = await execute(statement);
    expect(answer.results[0]?.runsWhole).toBe(true);
    const page = await pageOf(answer, 10);

    expect(page.rows).toHaveLength(10);
    expect(page.sourceEnd).toEqual({ rowCount: MANY + 100 });
    expect(requests.at(-1)).toBe(`GET ${statement}#3`);
    expect(requests.some((request) => request.startsWith("DELETE"))).toBe(false);
  });

  test("ends one that names a writing word only in a string, a comment or a name", async () => {
    const statement = "SELECT query, 'DELETE' FROM large -- UPDATE";
    scripts.set(statement, largeScript());
    const { execute } = await opened();

    expect((await pageOf(await execute(statement), 10)).sourceEnd).toEqual({});
    expect(requests.at(-1)).toBe(`DELETE ${statement}`);
  });

  test("counts the rows it answered, as a small result does, whatever count the engine gave", async () => {
    const statement = "CALL x.y()";
    scripts.set(statement, [{ rows: numbered(1, MANY) }, { after: { updateType: "CALL", updateCount: 42 } }]);
    const { execute } = await opened();

    expect((await pageOf(await execute(statement), 10)).sourceEnd).toEqual({ rowCount: MANY });
  });
});

describe("a statement that fails after its first rows", () => {
  const error = { message: "Division by zero", errorName: "DIVISION_BY_ZERO", errorType: "USER_ERROR" };

  test("fails the pull with its own words, once", async () => {
    scripts.set(LARGE, [{ rows: numbered(1, MANY), after: { error } }]);
    const { execute } = await opened();

    const answer = await execute(LARGE, { runId: "run-1" });

    expect(await refusalOf(() => pageOf(answer))).toEqual({ kind: "query", message: "Division by zero" });
    expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([`DELETE ${LARGE}`]);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test("is told by the pull alone where the close would read on", async () => {
    const statement = "EXECUTE large";
    scripts.set(statement, [{ rows: numbered(1, MANY), after: { error } }]);
    const { execute } = await opened();

    expect(await refusalOf(async () => pageOf(await execute(statement)))).toEqual({
      kind: "query",
      message: "Division by zero",
    });
  });

  test("before its first part came leaves nothing to cancel", async () => {
    scripts.set(LARGE, [{ after: { error } }]);
    const { execute, cancel } = await opened();

    await refusalOf(() => execute(LARGE, { runId: "run-1" }));

    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("fails the close where its rows were read to nobody", async () => {
    const statement = "SELECT * FROM TABLE(pg.system.query(query => 'DELETE FROM t RETURNING *'))";
    scripts.set(statement, [{ rows: numbered(1, MANY) }, { after: { error } }]);
    const { execute } = await opened();

    const answer = await execute(statement);

    expect(await refusalOf(() => pageOf(answer, 10))).toEqual({ kind: "query", message: "Division by zero" });
  });

  test("leaves a page that was full before it as it is", async () => {
    scripts.set(LARGE, [{ rows: numbered(1, MANY), after: { error } }]);
    const { execute } = await opened();

    expect((await pageOf(await execute(LARGE), 10)).rows).toHaveLength(10);
  });
});

describe("a cancel", () => {
  test("reaches a statement whose rows wait, which then fails as cancelled", async () => {
    scripts.set(LARGE, largeScript());
    const { execute, cancel } = await opened();
    const answer = await execute(LARGE, { runId: "run-1" });

    expect(await cancel("run-1")).toEqual({ cancelled: true });

    expect(await refusalOf(() => pageOf(answer))).toEqual({ kind: "cancelled", message: "Query was canceled" });
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("finds nothing once the rows were read to their end, or their source was closed", async () => {
    scripts.set(LARGE, largeScript());
    const { execute, cancel } = await opened();

    await pageOf(await execute(LARGE, { runId: "read" }));
    await pageOf(await execute(LARGE, { runId: "closed" }), 10);

    expect(await cancel("read")).toEqual({ cancelled: false });
    expect(await cancel("closed")).toEqual({ cancelled: false });
  });

  test("and a read of a panel do not wait for the answers whose rows wait", async () => {
    scripts.set(LARGE, largeScript());
    scripts.set(ACTIVE, [{}]);
    const { execute, cancel, sessions } = await opened();
    const waiting: ExecuteAnswer[] = [];
    for (let at = 0; at < 10; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each holds its socket before the next is sent.
      waiting.push(await execute(LARGE, { runId: `run-${at}` }));
    }

    expect(await sessions()).toEqual({ activeSessions: [] });
    expect(await cancel("run-0")).toEqual({ cancelled: true });

    await Promise.all(waiting.map((answer) => answer.results[0]?.close()));
  });

  test("of the call itself ends a statement whose rows wait, on the cluster too", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();
    const controller = new AbortController();
    const answer = await execute(LARGE, {}, callContext(controller.signal));
    controller.abort();

    const pull = answer.results[0]!.next({ maxRows: 1e6, maxBytes: BATCH_MAX_BYTES, measure: () => 1 });
    // The first part was read before the cancel; the pull after it finds the request ended.
    await pull;
    const refused = await refusalOf(() =>
      answer.results[0]!.next({ maxRows: 1e6, maxBytes: BATCH_MAX_BYTES, measure: () => 1 }),
    );
    await answer.results[0]!.close();

    expect(refused).toEqual({ kind: "cancelled", message: "The request to Trino was cancelled" });
    expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([`DELETE ${LARGE}`]);
  });

  test("does not wait for the reads of panels that are not answered, eight of which are sent at once", async () => {
    scripts.set(ACTIVE, [{}]);
    scripts.set(LARGE, largeScript());
    const { execute, cancel, sessions } = await opened();
    await execute(LARGE, { runId: "run-1" });
    const panels = Promise.withResolvers<void>();
    holds.set(`POST ${ACTIVE}#0`, panels.promise);
    const reads = Array.from({ length: 9 }, () => sessions());

    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect(requests.filter((request) => request === `POST ${ACTIVE}#0`)).toHaveLength(8);

    panels.resolve();
    expect(await Promise.all(reads)).toHaveLength(9);
  });

  test("and a panel are answered while sixteen answers wait, and the seventeenth waits for one of them", async () => {
    scripts.set(LARGE, largeScript());
    scripts.set(ACTIVE, [{}]);
    const { execute, cancel, sessions } = await opened();
    const waiting = await Promise.all(Array.from({ length: 16 }, (_, at) => execute(LARGE, { runId: `run-${at}` })));
    const another = execute("SELECT 1");

    expect(await sessions()).toEqual({ activeSessions: [] });
    expect(await cancel("run-0")).toEqual({ cancelled: true });
    expect(requests).not.toContain("POST SELECT 1#0");

    await waiting[0]!.results[0]!.close();
    expect((await pageOf(await another)).rows).toEqual([[1, "one"]]);
    await Promise.all(waiting.slice(1).map((answer) => answer.results[0]!.close()));
  });

  test("and the pages of an answer that is read on do not wait behind the answers and statements in line", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();
    const answers = await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    // Two more stand in line: one place comes free with the end of the answer read here, and one as another is closed.
    const inLine = [execute(LARGE), execute("SELECT 1")];

    expect((await pageOf(answers[0]!)).rows).toHaveLength(MANY + 100);
    const seventeenth = await inLine[0]!;
    await answers[1]!.results[0]!.close();

    expect((await pageOf(await inLine[1]!)).rows).toEqual([[1, "one"]]);
    await Promise.all([...answers.slice(2), seventeenth].map((answer) => answer.results[0]!.close()));
  });

  test.each<{ end: string; run: (session: Awaited<ReturnType<typeof opened>>, statement: string) => Promise<unknown> }>(
    [
      { end: "is read to its end", run: async ({ execute }) => pageOf(await execute(LARGE)) },
      {
        end: "is closed in its first page",
        run: async ({ execute }, statement) => {
          scripts.set(statement, largeScript());
          await (await execute(statement)).results[0]!.close();
        },
      },
      { end: "is refused", run: ({ execute }) => refusalOf(() => execute(REFUSED)) },
      {
        end: "fails in a later page",
        run: async ({ execute }, statement) => {
          const error = { message: "no", errorName: "GENERIC_INTERNAL_ERROR", errorType: "INTERNAL_ERROR" };
          scripts.set(statement, [{ rows: numbered(1, 512) }, { after: { error } }]);
          const answer = await execute(statement);
          await refusalOf(() => pageOf(answer));
        },
      },
      {
        end: "is stopped while its first page is on its way",
        run: ({ execute }) => {
          const call = new AbortController();
          onRequest = (request) => {
            if (request === "POST SELECT held#0") call.abort();
          };
          return refusalOf(() => execute("SELECT held", {}, callContext(call.signal)));
        },
      },
    ],
  )("is not needed for the place of an answer that $end", async ({ run }) => {
    scripts.set(LARGE, largeScript());
    holds.set("POST SELECT held#0", new Promise<void>(() => {}));
    const session = await opened();
    for (let time = 0; time < 17; time += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one more than there are places, one after the other.
      await run(session, `SELECT ${time} FROM large`);
    }

    expect((await pageOf(await session.execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test("reaches a statement in line for its place, which is then never sent", async () => {
    scripts.set(LARGE, largeScript());
    const { execute } = await opened();
    const waiting = await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    const call = new AbortController();
    const refused = refusalOf(() => execute("SELECT 1", {}, callContext(call.signal)));
    call.abort();

    expect(await refused).toEqual({ kind: "cancelled", message: "The request to Trino was cancelled" });

    expect(requests).not.toContain("POST SELECT 1#0");
    await Promise.all(waiting.map((answer) => answer.results[0]!.close()));
  });

  test("is one of two that are sent at once", async () => {
    const names = [1, 2, 3].map((n) => `SELECT ${n} FROM large`);
    scripts.set(ACTIVE, [{}]);
    const { execute, cancel, sessions } = await opened();
    const cancels = Promise.withResolvers<void>();
    for (const name of names) {
      scripts.set(name, largeScript());
      holds.set(`DELETE ${name}`, cancels.promise);
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      await execute(name, { runId: name });
    }
    const second = arrivalOf(`DELETE ${names[1]}`);
    const sent = names.map((name) => cancel(name));
    await second;
    await sessions();

    expect(requests.filter((request) => request.startsWith("DELETE"))).toHaveLength(2);

    cancels.resolve();
    expect(await Promise.all(sent)).toEqual(names.map(() => ({ cancelled: true })));
  });
});

describe("a session that closes", () => {
  const deletes = () => requests.filter((request) => request.startsWith("DELETE")).sort();

  test("ends every statement that only reads and whose rows wait, and fails their next pull", async () => {
    const other = `${LARGE} WHERE n > 0`;
    scripts.set(LARGE, largeScript());
    scripts.set(other, largeScript());
    const { execute, close } = await opened();
    const answers = [await execute(LARGE), await execute(other)];

    await close();

    expect(deletes()).toEqual([`DELETE ${LARGE}`, `DELETE ${other}`]);
    for (const answer of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(() => pageOf(answer))).toEqual({
        kind: "cancelled",
        message: "The request to Trino was cancelled",
      });
    }
    expect(deletes()).toHaveLength(2);
  });

  test("lets go of one that may write without ending it, and ends none that is over", async () => {
    const statement = "EXECUTE large";
    scripts.set(LARGE, largeScript());
    scripts.set(statement, largeScript());
    const { execute, close } = await opened();
    await pageOf(await execute(LARGE));
    await execute("SELECT 1");
    await execute(statement);

    await close();

    expect(deletes()).toEqual([]);
  });

  test("ends one whose next page is on its way", async () => {
    scripts.set(LARGE, [{ rows: numbered(1, 300) }, { rows: numbered(301, 400) }]);
    holds.set(`GET ${LARGE}#1`, new Promise<void>(() => {}));
    const { execute, close } = await opened();
    const answer = await execute(LARGE);
    const asked = arrivalOf(`GET ${LARGE}#1`);
    const refused = refusalOf(() => pageOf(answer));
    await asked;

    await close();

    expect(deletes()).toEqual([`DELETE ${LARGE}`]);
    expect((await refused).kind).toBe("cancelled");
  });

  test("ends one whose first page is on its way, once that has named it", async () => {
    scripts.set(LARGE, largeScript());
    const first = Promise.withResolvers<void>();
    holds.set(`POST ${LARGE}#0`, first.promise);
    const { execute, close } = await opened();
    const asked = arrivalOf(`POST ${LARGE}#0`);
    const refused = refusalOf(() => execute(LARGE));
    await asked;

    const closing = close();
    first.resolve();
    await closing;

    expect(requests).toEqual([`POST ${LARGE}#0`, `DELETE ${LARGE}`]);
    expect(await refused).toEqual({ kind: "cancelled", message: "The request to Trino was cancelled" });
  });

  test("submits no statement that still stood in line for a connection", async () => {
    scripts.set(LARGE, largeScript());
    const { execute, close } = await opened();
    await Promise.all(Array.from({ length: 16 }, () => execute(LARGE)));
    const inLine = ["INSERT INTO t SELECT 1", "SELECT 2"].map((statement) => refusalOf(() => execute(statement)));

    await close();

    const refused = { kind: "cancelled", message: "The request to Trino was cancelled" };
    expect(await Promise.all(inLine)).toEqual([refused, refused]);
    // Whatever was sent before this came before it.
    await fetch(`http://127.0.0.1:${server.port}/v1/statement`, { method: "POST", body: "after the close" });
    const submitted = requests.filter((request) => request.startsWith("POST"));
    expect(submitted).toEqual([...Array.from({ length: 16 }, () => `POST ${LARGE}#0`), "POST after the close#0"]);
    expect(deletes()).toHaveLength(16);
  });

  test("waits no longer than a cancel for a first page that does not come", async () => {
    holds.set(`POST ${LARGE}#0`, new Promise<void>(() => {}));
    const { execute, close } = await opened();
    const asked = arrivalOf(`POST ${LARGE}#0`);
    const refused = refusalOf(() => execute(LARGE));
    await asked;
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spied = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms !== 5000) return timeout(ms);
      // Past the call that asked for it, as time is.
      queueMicrotask(() => deadline.abort());
      return deadline.signal;
    });
    cleanups.push(async () => spied.mockRestore());

    await close();

    expect((await refused).kind).toBe("cancelled");
    expect(requests).toEqual([`POST ${LARGE}#0`]);
  });
});

describe("a connection the coordinator ends in the middle of a page", () => {
  const cutShort: Script = [{ rows: numbered(1, 1024), stalls: true }];

  test.each([30, 240])("after the rows waited %d seconds is told as one that would not wait", async (seconds) => {
    scripts.set(LARGE, cutShort);
    const { execute } = await opened();
    const clock = movedClock(0);

    const answer = await execute(LARGE);
    clock.later = seconds * 1000;
    await server.close();

    expect(await refusalOf(() => pageOf(answer))).toEqual({
      kind: "connection",
      message: `The connection to Trino ended in the middle of the result, whose rows had waited ${seconds} seconds to be read: a coordinator or a proxy in front of it may close one that nobody reads. Run the statement again, and read its rows without a long pause.`,
    });
  });

  test.each([0, 25])("after they waited %d seconds is told as the connection's failure", async (seconds) => {
    scripts.set(LARGE, cutShort);
    const { execute } = await opened();
    // A clock that has run for long, as a process's has: what the rows waited is counted from when they came.
    const clock = movedClock(240_000);

    const answer = await execute(LARGE);
    clock.later += seconds * 1000;
    await server.close();

    expect(await refusalOf(() => pageOf(answer))).toEqual({
      kind: "connection",
      message: "Trino could not be reached: The server ended the response before it was complete",
    });
  });
});

describe("a bound", () => {
  test("a refusal's text over 1 MiB is not read, and its status is told", async () => {
    const { execute } = await opened();

    expect(await refusalOf(() => execute(REFUSED))).toEqual({
      kind: "query",
      message: "Trino rejected the request with HTTP 400 in more than 1048576 bytes, so its reason was not read",
    });
  });

  /** One row whose text is `mib` MiB, a piece at a time. */
  const oneRow = (mib: number) =>
    function* (): Iterable<string> {
      yield '[1,"';
      for (let at = 0; at < mib; at += 1) yield "x".repeat(MIB);
      yield '"]';
    };

  test("a row over 32 MiB is refused with what to ask for instead, and ended on the cluster", async () => {
    scripts.set(LARGE, [{ rows: oneRow(40) }]);
    const { execute } = await opened();

    const answer = await execute(LARGE);
    const refused = await refusalOf(() => pageOf(answer));

    expect(refused).toEqual({
      kind: "query",
      message:
        "One row of the result is larger than 32 MiB and cannot be read here, so the statement was ended on the cluster. Select fewer columns, or a part of the largest value, for example with substr().",
    });
    expect(requests.at(-1)).toBe(`DELETE ${LARGE}`);
    expect((await pageOf(await execute("SELECT 1"))).rows).toEqual([[1, "one"]]);
  });

  test("a read of a panel's is refused past 32 MiB of rows over all its pages", async () => {
    const { sessions } = await opened();
    // Two pages, neither over the bound by itself.
    const half = numbered(1, 20 * 1024);
    scripts.set(ACTIVE, [{ rows: half }, { rows: half }]);

    const refused = await refusalOf(async () => sessions());

    expect(requests).toContain(`GET ${ACTIVE}#1`);
    expect(refused.message).toBe(
      "Trino answered one of Studio's own reads with more than 32 MiB of rows, so it was not read to its end. Ask for less at once, such as one schema or one table in the place of a whole catalog.",
    );
  });
});

describe("a row that is large by itself", () => {
  /** One row of `mib` MiB, its number first. */
  function* large(n: number, mib: number): Iterable<string> {
    yield `${n === 1 ? "" : ","}[${n},"`;
    for (let at = 0; at < mib; at += 1) yield "x".repeat(MIB);
    yield '"]';
  }
  const LIMIT: BatchLimit = {
    maxRows: 1000,
    maxBytes: BATCH_MAX_BYTES,
    measure: encodedRowBytes,
    readsNextRowBytes: true,
  };
  const saidOf = ({ rows, ...said }: RowBatch) => ({ rows: rows.map(([n]) => n), ...said });

  test("is announced before it is read, also as the first one", async () => {
    scripts.set(LARGE, [{}, { rows: () => large(1, 20) }]);
    const { execute } = await opened();

    const { results } = await execute(LARGE);
    const [source] = results as [ResultSource];

    expect(source.columns).toHaveLength(2);
    expect(saidOf(await source.next(LIMIT))).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    // What was read of it and what the sockets on both sides hold.
    expect(written.get(LARGE)).toBeLessThan(16 * MIB);
    const { rows } = await source.next(LIMIT);
    expect(String(rows[0]?.[1])).toHaveLength(20 * MIB);
    expect(await source.next(LIMIT)).toEqual({ rows: [], done: true });
    expect(await source.close()).toEqual({ rowCount: 1 });
  });

  test("is announced with the rows before it, and the next such row with a pull of its own", async () => {
    scripts.set(LARGE, [
      {
        rows: function* () {
          yield '[1,"one"]';
          yield* large(2, 3);
          yield* large(3, 3);
        },
      },
    ]);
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
    scripts.set(LARGE, [{ rows: () => large(1, 3) }]);
    const { execute } = await opened();
    const { readsNextRowBytes: _, ...limit } = LIMIT;

    const [source] = (await execute(LARGE)).results as [ResultSource];

    expect(saidOf(await source.next(limit))).toEqual({ rows: [1], done: false });
  });

  /** One row whose second cell is a list of `items` items, of 1 MiB and more where there are very many. */
  function* listed(n: number, items: number): Iterable<string> {
    yield `${n === 1 ? "" : ","}[${n},[{ "k":1}`;
    for (let at = 1; at < items; at += 1000) yield ',{"k":1.50}'.repeat(Math.min(1000, items - at));
    yield "]]";
  }

  test("shows its lists as text where they have very many items, and says so with its close", async () => {
    const items = ROW_MAX_PARTS / 2 + 1;
    scripts.set(LARGE, [
      {
        rows: function* () {
          yield* listed(1, 2);
          yield* listed(2, items);
          yield* listed(3, 2);
        },
      },
    ]);
    const { execute } = await opened();

    const answer = await execute(LARGE);
    const { rows, sourceEnd } = await pageOf(answer);

    expect(answer.warnings).toEqual([]);
    expect(rows.filter(([n]) => n !== 2)).toEqual([
      [1, [{ k: 1 }, { k: 1.5 }]],
      [3, [{ k: 1 }, { k: 1.5 }]],
    ]);
    const list = [...listed(2, items)].join("");
    expect(rows[1]?.[1] === list.slice(list.indexOf("[{"), -1)).toBe(true);
    expect(sourceEnd).toEqual({ rowCount: 3, warnings: [staysTextWarning(["body"])] });
  });

  test("is named once with the columns of every page that has such a row", async () => {
    const items = `[${"1,".repeat(ROW_MAX_PARTS)}"${"x".repeat(BATCH_MAX_BYTES)}"]`;
    scripts.set(LARGE, [
      { rows: () => [`[${items},1]`] },
      { rows: () => [`[1,${items}],[2,${items}]`] },
      { rows: () => ["[3,[1]]"] },
    ]);
    const { execute } = await opened();

    const { rows, sourceEnd } = await pageOf(await execute(LARGE));

    expect(rows.map((row) => row.map((cell) => (cell === items ? "items" : cell)))).toEqual([
      ["items", 1],
      [1, "items"],
      [2, "items"],
      [3, [1]],
    ]);
    expect(sourceEnd).toEqual({ rowCount: 4, warnings: [staysTextWarning(["n", "body"])] });
  });

  test("is read whole by a page, and by the close of a statement that may write", async () => {
    const statement = "EXECUTE large";
    const script: Script = [{ rows: () => large(1, 20) }, { rows: () => large(1, 3) }];
    scripts.set(LARGE, script);
    scripts.set(statement, script);
    const { execute } = await opened();

    const page = await pageOf(await execute(LARGE));
    const [source] = (await execute(statement)).results as [ResultSource];

    expect(page.rows.map(([, body]) => String(body).length)).toEqual([20 * MIB, 3 * MIB]);
    expect(await source.close()).toEqual({ rowCount: 2 });
  });
});
