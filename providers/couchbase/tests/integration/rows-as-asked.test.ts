/**
 * How the rows of an editor's statement are read: a small result whole, a large one a part of the answer at a time, over
 * a scripted cluster on a real loopback socket whose answer each test writes piece by piece. What the server says and
 * when was measured on Couchbase Server 8.0.2 (docs/couchbase.md).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { LookupFunction } from "node:net";
import {
  ANSWER_LIST_MAX,
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  type ExecuteAnswer,
  PAGE_MAX_BYTES,
  type ResultSource,
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  type RowBatch,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, type ProviderErrorRecord } from "@libredb/provider-sdk/errors";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { encodeValue } from "@libredb/provider-sdk/values";
import { openHttpTransport } from "../../src/http-transport";
import type { CouchbaseAnswer } from "../../src/transport";
import { type CouchbaseSession, couchbaseProviderImpl } from "../../src/provider";
import { loopbackEgress } from "../helpers/egress";
import { QUERY_PATH, type ScriptedServer, startScriptedServer } from "../helpers/scripted-server";

const impl = couchbaseProviderImpl(openHttpTransport);
const MIB = 1_048_576;
const ALL: BatchLimit = { maxRows: 1_000_000, maxBytes: 64 * MIB, measure: () => 1, readsNextRowBytes: true };
const SIGNATURE = '{"id":"number","note":"string"}';
const METRICS = '"metrics":{"elapsedTime":"9ms","executionTime":"7ms"';
/** A write as the engine reads it, with rows. */
const WRITE = "UPDATE t SET a = 1 RETURNING META().id";

let server: ScriptedServer;
/** The statements' answers in the order they came, each open until its test ends it. */
let answers: ServerResponse[] = [];
let arrivals: ((response: ServerResponse) => void)[] = [];
/** Stands in for the lookup of a host once a test sets it. */
let dial: LookupFunction | undefined;
const sessions: CouchbaseSession[] = [];

beforeAll(async () => {
  server = await startScriptedServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  dial = undefined;
  answers = [];
  arrivals = [];
  server.requests.length = 0;
  server.route = ({ path }) => {
    if (path === "/pools/default/nodeServices") return { json: server.nodeServices() };
    if (path !== QUERY_PATH) return { json: {} };
    return {
      write: (response) => {
        answers.push(response);
        arrivals.shift()?.(response);
      },
    };
  };
});

afterEach(async () => {
  for (const response of answers) if (!response.writableEnded) response.destroy();
  await Promise.all(sessions.splice(0).map((session) => impl.close(session, context())));
});

function context(signal: AbortSignal = new AbortController().signal, deadlineMs = 30_000): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal,
    env: { get: () => undefined },
    socketEgress: {
      lookup: (host) => {
        const lookup = loopbackEgress().source(host) as LookupFunction;
        return ((...asked: Parameters<LookupFunction>) => (dial ?? lookup)(...asked)) as LookupFunction;
      },
    },
  };
}

async function open(): Promise<CouchbaseSession> {
  const { handle } = await impl.open({
    ...context(),
    engine: "couchbase",
    connectionId: "cb-rows",
    connection: { host: "127.0.0.1", port: server.port, user: "u", password: randomUUID(), database: "travel" },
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
  });
  sessions.push(handle);
  return handle;
}

/** The next statement's response, once the cluster has the statement. */
const arrival = (): Promise<ServerResponse> => new Promise((resolve) => arrivals.push(resolve));

const execute = (session: CouchbaseSession, statement: string, ctx = context()): Promise<ExecuteAnswer> =>
  impl.console.execute(session, { statement, page: { unlimited: true } }, ctx);

/** Starts `statement` and answers its call beside the response to write to. */
async function started(session: CouchbaseSession, statement = "SELECT 1", ctx = context()) {
  const arrived = arrival();
  const answer = execute(session, statement, ctx);
  answer.catch(() => {});
  return { answer, response: await arrived };
}

const headOf = (signature: string): string => `{\n"requestID": "r",\n"signature": ${signature},\n"results": [\n`;
const endOf = (rest = "", metrics = ""): string => `\n],\n${rest}"status": "success",\n${METRICS}${metrics}}\n}\n`;

function begin(response: ServerResponse, text: string): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.write(text);
}

const rowText = (id: number, length = 1_000): string => `{"id":${id},"note":"${"n".repeat(length)}"}`;
const rowsText = (from: number, to: number, length?: number): string =>
  Array.from({ length: to - from }, (_, at) => rowText(from + at, length)).join(",\n");

/** Whether the client closed the connection before the answer ended. */
const cut = async (response: ServerResponse): Promise<boolean> => {
  if (!response.destroyed) await once(response, "close");
  return !response.writableFinished;
};

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0]!;

async function readAll(source: ResultSource, limit = ALL): Promise<{ rows: (readonly unknown[])[]; names: string[] }> {
  const rows: (readonly unknown[])[] = [];
  const names = source.columns.map(({ name }) => name);
  for (let batch: RowBatch | undefined; batch?.done !== true;) {
    batch = await source.next(limit);
    names.push(...(batch.newColumns ?? []).map(({ name }) => name));
    for (const row of batch.rows) expect(row).toHaveLength(names.length);
    rows.push(...batch.rows);
  }
  return { rows, names };
}

/** What a failure carries as the record throws it: its kind and its words. */
async function failureOf(run: Promise<unknown>): Promise<{ kind: string; message: string }> {
  try {
    await run;
  } catch (error) {
    const found = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as ProviderErrorRecord | undefined;
    if (found === undefined) throw error;
    return { kind: found.kind, message: (error as Error).message };
  }
  throw new Error("expected a failure");
}

/** A result of 300 rows that has begun, and is answered with the first ones. */
async function begun(session: CouchbaseSession, statement?: string, ctx?: CallContext) {
  const { answer, response } = await started(session, statement, ctx);
  begin(response, `${headOf(SIGNATURE)}${rowsText(0, 300)}`);
  const source = sourceOf(await answer);
  return { source, response };
}

describe("a small result", () => {
  test("is answered whole, with its count, its warnings and the server's own time", async () => {
    const { answer, response } = await started(await open());
    begin(response, `${headOf(SIGNATURE)}${rowsText(0, 3)}`);
    response.end(endOf('"warnings": [{"code": 1, "msg": "advice"}],\n'));

    const { results, warnings, executionTimeMs } = await answer;

    expect(results[0]!.rowCount).toBe(3);
    expect(warnings).toEqual([{ code: 1, message: "advice" }]);
    expect(executionTimeMs).toBe(7);
    expect((await readAll(results[0]!)).rows.map(([id]) => id)).toEqual([0, 1, 2]);
    expect(await results[0]!.close()).toBeUndefined();
  });

  test("is read the same wherever the network cuts it", async () => {
    const text = `${headOf('"json"')}{"a":"\u20ac \\" ],}"},\n{"b":[1,{"c":9007199254740993}]},\n{}${endOf()}`;
    const bytes = Buffer.from(text);
    const session = await open();
    for (let at = 1; at < bytes.length; at += 1) {
      const { answer, response } = await started(session);
      response.writeHead(200, { "content-type": "application/json" });
      response.socket!.setNoDelay(true);
      response.write(bytes.subarray(0, at));
      await new Promise((resolve) => setImmediate(resolve));
      response.end(bytes.subarray(at));
      const source = sourceOf(await answer);
      expect(source.columns.map(({ name }) => name)).toEqual(["a", "b"]);
      expect((await readAll(source)).rows).toEqual([
        ['\u20ac " ],}', undefined],
        [undefined, [1, { c: "9007199254740993" }]],
        [undefined, undefined],
      ]);
    }
  });

  test("that ends exactly with the first part's bound is one still, and one row more is not", async () => {
    const session = await open();
    // The rows and what stands between them, as the server sends them.
    const fits = Math.floor(ROW_QUEUE_BYTES / (rowText(100).length + 2)) - 2;
    for (const [rows, isWhole] of [
      [fits, true],
      [fits * 3, false],
    ] as const) {
      const { answer, response } = await started(session);
      begin(response, `${headOf(SIGNATURE)}${rowsText(100, 100 + rows)}`);
      response.end(endOf());
      const source = sourceOf(await answer);
      expect(source.rowCount !== undefined).toBe(isWhole);
      expect((await readAll(source)).rows).toHaveLength(rows);
      await source.close();
    }
  });
});

describe("a large result", () => {
  test("is answered with its first part and read once and in its order; its close says the count and warnings", async () => {
    const { source, response } = await begun(await open());
    expect(source.rowCount).toBeUndefined();
    expect(source.runsWhole).toBeUndefined();
    expect(source.columns.map(({ name }) => name)).toEqual(["id", "note"]);
    response.write(`,\n${rowsText(300, 2_000)}`);
    response.end(endOf('"warnings": [{"code": 1, "msg": "advice"}],\n'));

    const { rows } = await readAll(source, { ...ALL, maxRows: 77 });

    expect(rows.map(([id]) => id)).toEqual(Array.from({ length: 2_000 }, (_, id) => id));
    expect(await source.close()).toEqual({ rowCount: 2_000, warnings: [{ code: 1, message: "advice" }] });
  });

  test("of small rows is answered at 10,000 of them, however few bytes they are", async () => {
    const { answer, response } = await started(await open());
    begin(response, `${headOf('{"n":"number"}')}${Array.from({ length: 12_000 }, (_, n) => `{"n":${n}}`).join(",")}`);
    const source = sourceOf(await answer);
    expect(source.rowCount).toBeUndefined();
    response.end(endOf());
    expect((await readAll(source)).rows).toHaveLength(12_000);
  });

  test("the fields of a wildcard that later rows bring are columns after the first ones", async () => {
    const { answer, response } = await started(await open(), "SELECT t.* FROM t");
    begin(response, `${headOf('{"*":"*"}')}${rowsText(0, 300)}`);
    const source = sourceOf(await answer);
    expect(source.columns.map(({ name }) => name)).toEqual(["id", "note"]);
    response.end(`,\n{"id":300,"":"empty","late":null},\n{"late":1,"(No column name)":2}${endOf()}`);

    const { rows, names } = await readAll(source);

    expect(names).toEqual(["id", "note", "(No column name) (2)", "late", "(No column name)"]);
    expect(rows.slice(-2).map((row) => [...row])).toEqual([
      [300, undefined, "empty", null, undefined],
      [undefined, undefined, undefined, 1, 2],
    ]);
  });

  test("a field with an empty name keeps its column's name from one that comes later", async () => {
    const { answer, response } = await started(await open(), "SELECT t.* FROM t");
    begin(response, `${headOf('{"*":"*"}')}${rowsText(0, 300)},{"":1},`);
    const source = sourceOf(await answer);
    let read = 0;
    const names = source.columns.map(({ name }) => name);
    while (read < 301) {
      const batch = await source.next(ALL);
      read += batch.rows.length;
      names.push(...(batch.newColumns ?? []).map(({ name }) => name));
    }
    response.end(`{"(No column name)":2}${endOf()}`);
    const last = await source.next(ALL);
    expect(names).toEqual(["id", "note", "(No column name)"]);
    expect(last.newColumns).toEqual([{ name: "(No column name) (2)" }]);
    expect(last.rows).toEqual([[undefined, undefined, undefined, 2]]);
  });

  test("its last rows say that they are the last where the end came with them", async () => {
    const { source, response } = await begun(await open());
    while ((await source.next(ALL)).rows.at(-1)![0] !== 298);
    response.end(`,${rowText(300)}${endOf()}`);
    const batches = [await source.next(ALL)];
    while (batches.at(-1)!.done !== true) batches.push(await source.next(ALL));
    expect(batches.at(-1)!.rows.at(-1)![0]).toBe(300);
  });

  test("fields its signature does not name bring no column", async () => {
    const { source, response } = await begun(await open());
    response.write(',\n{"id":300,"other":1}');
    response.end(endOf());
    const { rows, names } = await readAll(source);
    expect(names).toEqual(["id", "note"]);
    expect(rows.at(-1)).toEqual([300, undefined]);
  });

  test("rows that share no field are made into cells a part at a time, also where the result is small", async () => {
    const { answer, response } = await started(await open(), "SELECT t.* FROM t");
    const fields = 3_000;
    begin(response, headOf('{"*":"*"}'));
    response.end(`${Array.from({ length: fields }, (_, at) => `{"f${at}":${at}}`).join(",")}${endOf()}`);
    const source = sourceOf(await answer);
    const first = await source.next(ALL);
    expect(first.rows).toHaveLength(333);
    expect(first.done).toBe(false);
    let count = first.rows.length;
    for (let done = false; !done;) {
      const batch = await source.next(ALL);
      for (const [at, row] of batch.rows.entries()) expect(row[count + at]).toBe(count + at);
      count += batch.rows.length;
      done = batch.done;
    }
    expect(count).toBe(fields);
    expect(await source.close()).toEqual({ rowCount: fields });
  });

  test("more different fields than there may be columns is refused, before the answer and after it", async () => {
    const wide = (from: number, length = 40_000): string =>
      `{${Array.from({ length }, (_, at) => `"${from + at}x":0`).join(",")}}`;
    const session = await open();
    const { answer, response } = await started(session, "SELECT t.* FROM t");
    begin(response, `${headOf('{"*":"*"}')}${wide(0, ANSWER_LIST_MAX.columns + 1)},`);
    expect(await failureOf(answer)).toEqual({
      kind: "byte-budget-refusal",
      message: expect.stringContaining("Name the fields to read in the SELECT list."),
    });
    expect(await cut(response)).toBe(true);

    const second = await started(session, "SELECT t.* FROM t");
    begin(second.response, `${headOf('{"*":"*"}')}${wide(0)},`);
    const source = sourceOf(await second.answer);
    second.response.write(`${wide(40_000)},`);
    expect((await source.next(ALL)).rows).toHaveLength(1);
    expect((await failureOf(source.next(ALL))).kind).toBe("byte-budget-refusal");
    expect(await source.close()).toEqual({});
    expect(await cut(second.response)).toBe(true);
  });

  test("a write with too many fields runs to its end before that is said, and its own failure comes first", async () => {
    const session = await open();
    const fields = Array.from({ length: ANSWER_LIST_MAX.columns + 1 }, (_, at) => `"${at}x":0`).join(",");
    for (const [end, words] of [
      [endOf(), "Name the fields to read in the SELECT list."],
      ['\n],\n"errors": [{"code": 12009, "msg": "DML Error"}],\n"status": "errors"}', "DML Error"],
    ] as const) {
      const { answer, response } = await started(session, "UPDATE t SET a = 1 RETURNING t.*");
      begin(response, `${headOf('{"*":"*"}')}{${fields}},`);
      response.write("{}");
      await new Promise((resolve) => setImmediate(resolve));
      response.end(end);
      const { message } = await failureOf(answer);
      expect(message).toContain(words);
      expect(message.includes("The statement ran to its end")).toBe(words !== "DML Error");
      expect(response.writableFinished).toBe(true);
    }
  });

  test("names of more than 4,194,304 characters together are refused", async () => {
    const session = await open();
    for (const [length, isShown] of [
      [4_194_304, true],
      [4_194_305, false],
    ] as const) {
      const { answer, response } = await started(session, "SELECT t.* FROM t");
      begin(response, headOf('{"*":"*"}'));
      response.end(`{"${"n".repeat(length)}":1}${endOf()}`);
      const reading = readAll(sourceOf(await answer));
      if (isShown) expect((await reading).rows).toEqual([[1]]);
      else expect((await failureOf(reading)).kind).toBe("byte-budget-refusal");
    }
  });

  test("a list row with too many items has them as text, and its close says so", async () => {
    const { answer, response } = await started(await open(), "SELECT RAW t.list FROM t");
    const many = `[${"0,".repeat(ROW_MAX_PARTS + 300_000)}0]`;
    begin(response, `${headOf('"array"')}[1,${many}]`);
    response.end(endOf());
    const source = sourceOf(await answer);
    const { rows } = await readAll(source);
    expect(rows).toEqual([[[1, many]]]);
    const end = await source.close();
    expect(end).toMatchObject({ rowCount: 1 });
    expect((end as { warnings: { message: string }[] }).warnings[0]!.message).toContain('"__value"');
  });
});

describe("a statement that fails behind its rows", () => {
  const ABORTED = `\n],\n"errors": [{"code": 5011, "msg": "Abort: \\"boom\\""}],\n"status": "fatal",\n${METRICS}}\n}\n`;

  test("fails a small result, whose rows are not answered as all there are", async () => {
    const { answer, response } = await started(await open());
    begin(response, `${headOf(SIGNATURE)}${rowsText(0, 3)}`);
    response.end(ABORTED);
    expect(await failureOf(answer)).toEqual({ kind: "query", message: expect.stringContaining('Abort: "boom"') });
  });

  test("fails the read that finds it and every one after it, and its close says nothing", async () => {
    const { source, response } = await begun(await open());
    response.end(ABORTED);
    const failure = await failureOf(readAll(source));
    expect(failure).toEqual({ kind: "query", message: expect.stringContaining('Abort: "boom"') });
    expect(await failureOf(source.next(ALL))).toEqual(failure);
    expect(await source.close()).toEqual({});
  });

  test("an answer that breaks off is no end, wherever it does", async () => {
    const session = await open();
    for (const tail of ["", ",", "\n]", '\n],\n"status": "success"', `\n],\n"status": "success",\n${METRICS}}`]) {
      const { source, response } = await begun(session);
      response.write(tail === "" ? " " : tail);
      response.end();
      expect(await failureOf(readAll(source))).toEqual({
        kind: "connection",
        message: "Couchbase request failed: The server's answer is not one whole JSON object, so its rows are not all",
      });
    }
    const { source, response } = await begun(session);
    response.destroy();
    expect(await failureOf(readAll(source))).toEqual({
      kind: "connection",
      message: "Couchbase request failed: The server ended the response before it was complete",
    });
  });

  test("rows that are no JSON fail it, and so does an answer that is none", async () => {
    const session = await open();
    const { answer, response } = await started(session);
    begin(response, `${headOf(SIGNATURE)}{"id":nope},`);
    expect((await failureOf(answer)).kind).toBe("connection");
    expect(await cut(response)).toBe(true);
    const second = await started(session);
    begin(second.response, "<html>");
    second.response.end();
    expect((await failureOf(second.answer)).kind).toBe("connection");
  });

  test("a write whose connection breaks off may have done a part of its work, and one that was not sent has not", async () => {
    const PARTLY = "The statement may have done a part of its work.";
    const session = await open();
    // Behind its first rows, and before a word of its answer.
    const { source, response } = await begun(session, WRITE);
    response.destroy();
    expect(await failureOf(readAll(source))).toEqual({
      kind: "connection",
      message: `Couchbase request failed: The server ended the response before it was complete. ${PARTLY}`,
    });
    const unheard = await started(session, WRITE);
    unheard.response.destroy();
    expect(await failureOf(unheard.answer)).toEqual({ kind: "connection", message: expect.stringContaining(PARTLY) });
    const read = await started(session);
    read.response.destroy();
    expect((await failureOf(read.answer)).message).not.toContain("part of its work");

    // A status that is no success, which says only where it refused the statement that nothing was done.
    const answered = async (statement: string, status: number, breaksOff = false): Promise<string> => {
      const { answer, response } = await started(session, statement);
      response.writeHead(status, { "content-type": "text/html" });
      response.write("<html>");
      if (breaksOff) setImmediate(() => response.destroy());
      else response.end();
      return (await failureOf(answer)).message;
    };
    expect(await answered(WRITE, 504)).toBe(`Couchbase request failed with HTTP 504. ${PARTLY}`);
    expect(await answered(WRITE, 500, true)).toEndWith(`before it was complete. ${PARTLY}`);
    expect(await answered(WRITE, 403)).not.toContain(PARTLY);
    expect(await answered("SELECT 1", 504)).toBe("Couchbase request failed with HTTP 504");
    expect(await answered("SELECT 1", 500, true)).toEndWith("before it was complete");

    const { route } = server;
    server.route = (request) =>
      request.path === "/pools/default/nodeServices"
        ? { json: { nodesExt: [{ hostname: "node1.local", services: { n1ql: REFUSED_LOOPBACK_PORT } }] } }
        : route(request);
    const refused = await failureOf(open().then((unreached) => execute(unreached, WRITE)));
    expect(refused).toEqual({ kind: "connection", message: expect.stringContaining("connection refused at") });
    expect(refused.message).not.toContain("part of its work");
  });

  test("one the server cuts at the statement's own time is a timeout", async () => {
    const words =
      "Couchbase request failed: The statement's time ended before all of its rows were read, so the server stopped it";
    for (const [statement, message] of [
      ["SELECT 1", words],
      [WRITE, `${words}. The statement may have done a part of its work.`],
    ] as const) {
      server.requests.length = 0;
      const { answer, response } = await started(await open(), statement, context(undefined, 40));
      begin(response, `${headOf(SIGNATURE)}${rowsText(0, 300)}`);
      const source = sourceOf(await answer);
      const { timeout } = server.queryBodies()[0]!;
      await Bun.sleep(Number.parseInt(String(timeout), 10));
      response.destroy();
      expect(await failureOf(readAll(source))).toEqual({ kind: "timeout", message });
    }
  });
});

describe("a page that is full early", () => {
  test("ends a statement that only reads by closing its connection", async () => {
    const { source, response } = await begun(await open());
    await source.next({ ...ALL, maxRows: 5 });
    expect(await source.close()).toEqual({});
    expect(await cut(response)).toBe(true);
  });

  test("reads any other to its end, keeps none of its rows, and says its count", async () => {
    const { source, response } = await begun(await open(), WRITE);
    expect(source.runsWhole).toBe(true);
    await source.next({ ...ALL, maxRows: 5 });
    let isClosed = false;
    const closing = source.close().then((end) => {
      isClosed = true;
      return end;
    });
    for (let part = 0; part < 20; part += 1) {
      if (!response.write(`,\n${rowsText(300 + part * 100, 400 + part * 100)}`)) await once(response, "drain");
    }
    expect(isClosed).toBe(false);
    response.end(endOf("", ',"mutationCount": 2300'));
    expect(await closing).toEqual({ rowCount: 2_300 });
  });

  test("a statement that is read to its end and fails there fails the close", async () => {
    const { source, response } = await begun(await open(), WRITE);
    const closing = source.close();
    response.end(`\n],\n"errors": [{"code": 12009, "msg": "DML Error"}],\n"status": "errors"}`);
    expect(await failureOf(closing as Promise<unknown>)).toEqual({
      kind: "query",
      message: expect.stringContaining("DML Error"),
    });
  });
});

describe("a call that is given up", () => {
  test("ends a statement that only reads, whose reads all say the first reason", async () => {
    const call = new AbortController();
    const { source, response } = await begun(await open(), "SELECT 1", context(call.signal));
    await source.next(ALL);
    const waiting = failureOf(readAll(source));
    call.abort();
    expect(await cut(response)).toBe(true);
    const failure = await waiting;
    expect(failure).toEqual({ kind: "cancelled", message: "Couchbase request failed: The request was cancelled" });
    expect(await failureOf(source.next(ALL))).toEqual(failure);
    expect(await source.close()).toEqual({});
  });

  test("lets any other run to its end, and then says that its rows were dropped", async () => {
    const call = new AbortController();
    const { source, response } = await begun(await open(), WRITE, context(call.signal));
    await source.next(ALL);
    call.abort();
    const reading = failureOf(readAll(source));
    response.write(`,\n${rowsText(300, 900)}`);
    response.end(endOf());
    const failure = await reading;
    expect(failure.kind).toBe("cancelled");
    expect(failure.message).toContain("The statement ran to its end");
    expect(response.writableFinished).toBe(true);
  });

  test("answers one that ended without rows nobody read", async () => {
    const call = new AbortController();
    const { answer, response } = await started(await open(), "DELETE FROM t", context(call.signal));
    call.abort();
    begin(response, headOf("null"));
    response.end(endOf("", ',"mutationCount": 7'));
    expect((await answer).results[0]!.rowCount).toBe(7);
  });
});

describe("the session's sockets", () => {
  test("every statement in line is told that its session closed, however many there are", async () => {
    const session = await open();
    await Promise.all(Array.from({ length: 8 }, () => begun(session)));
    const waiting = Promise.all(
      Array.from({ length: 24 }, (_, at) => failureOf(execute(session, at % 2 === 0 ? "SELECT 9" : WRITE))),
    );
    expect(await isSettled(waiting, session)).toBe(false);
    await impl.close(session, context());
    expect(new Set((await waiting).map(({ message }) => message))).toEqual(
      new Set(["Couchbase request failed: The connection was closed, so the request did not complete"]),
    );
  });

  test("a write whose time ends while its connection opens says so, and not that it ran", async () => {
    const session = await open();
    const { source } = await begun(session);
    await source.close();
    const { promise: dialled, resolve } = Promise.withResolvers<void>();
    dial = () => resolve();
    const call = new AbortController();
    const write = failureOf(execute(session, WRITE, context(call.signal)));
    await dialled;
    call.abort(new DOMException("late", "TimeoutError"));
    const failure = await write;
    expect(failure.message).not.toContain("ran to its end");
    expect(failure.message).not.toContain("cancelled");
  });

  /** As many results as may wait at once, begun and not read. */
  async function eight(session: CouchbaseSession, statement?: string) {
    return Promise.all(Array.from({ length: 8 }, () => begun(session, statement)));
  }

  test("a panel does not wait for eight answers whose rows wait, and a ninth statement does", async () => {
    const session = await open();
    const waiting = await eight(session);
    const ninth = execute(session, "SELECT 9");
    const arrived = arrival();
    // The catalog's statement comes to the cluster, and the ninth of the editor's does not.
    const listing = impl.objects!.tree!(session, { action: "containers" }, context());
    const catalog = await arrived;
    expect(String(server.queryBodies().at(-1)!.statement)).not.toBe("SELECT 9");
    begin(catalog, headOf("null"));
    catalog.end(endOf());
    await listing;

    const next = arrival();
    await waiting[0]!.source.close();
    const response = await next;
    expect(String(server.queryBodies().at(-1)!.statement)).toBe("SELECT 9");
    begin(response, headOf("null"));
    response.end(endOf());
    await ninth;
  });

  for (const statement of ["SELECT 9", WRITE]) {
    test(`a statement that waits for one is not sent once its session closes, nor once its call is given up: ${statement}`, async () => {
      const session = await open();
      const waiting = await eight(session);
      const call = new AbortController();
      const given = failureOf(execute(session, statement, context(call.signal)));
      const ninth = failureOf(execute(session, statement));
      // Both stand in line once a request sent after them was answered.
      const { promise, resolve } = Promise.withResolvers<ServerResponse>();
      arrivals.push(resolve);
      const listing = impl.objects!.tree!(session, { action: "containers" }, context());
      const catalog = await promise;
      begin(catalog, headOf("null"));
      catalog.end(endOf());
      await listing;
      call.abort(new DOMException("too late", "TimeoutError"));
      expect(await given).toEqual({
        kind: "timeout",
        message: expect.stringContaining("and its time ended before that, so it was not sent"),
      });
      await impl.close(session, context());
      expect(await ninth).toEqual({
        kind: "cancelled",
        message: "Couchbase request failed: The connection was closed, so the request did not complete",
      });
      expect(await Promise.all(waiting.map(({ response }) => cut(response)))).toEqual(Array(8).fill(true));
      expect(server.queryBodies().filter((body) => body.statement === statement)).toHaveLength(0);
    });
  }

  test("a session that closes waits for the end of what may write", async () => {
    const session = await open();
    const { source, response } = await begun(session, WRITE);
    await source.next(ALL);
    let isClosed = false;
    const closing = impl.close(session, context()).then(() => {
      isClosed = true;
    });
    response.write(`,\n${rowsText(300, 900)}`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(isClosed).toBe(false);
    response.end(endOf());
    await closing;
    expect(response.writableFinished).toBe(true);
    expect(await failureOf(source.next(ALL))).toEqual({
      kind: "cancelled",
      message:
        "The connection was closed after the statement was sent. The statement ran to its end, and its rows were dropped",
    });
  });

  test("a read that waits when its session closes is told so", async () => {
    const session = await open();
    const { source } = await begun(session);
    await source.next(ALL);
    const waiting = failureOf(readAll(source));
    await impl.close(session, context());
    expect(await waiting).toEqual({
      kind: "cancelled",
      message: "Couchbase request failed: The connection was closed, so the request did not complete",
    });
  });
});

describe("a row that is large by itself", () => {
  const OPENING = '{"id":1,"note":"';
  /** Writes a row of `bytes` bytes in pieces, as fast as it is taken. */
  async function writeRow(response: ServerResponse, bytes: number, end = ""): Promise<void> {
    response.setMaxListeners(100);
    response.write(OPENING);
    const piece = "n".repeat(MIB);
    let left = bytes - OPENING.length - 2;
    for (; left > 100 && !response.destroyed; left -= Math.min(piece.length, left - 100)) {
      if (!response.write(piece.slice(0, left - 100))) {
        await Promise.race([once(response, "drain"), once(response, "close")]);
      }
    }
    // Its last bytes in one part with what follows it.
    if (!response.destroyed) response.write(`${piece.slice(0, left)}"}${end}`);
  }

  test("is announced once 1 MiB of it came, also as the first one, and read when it is asked for", async () => {
    const { answer, response } = await started(await open());
    begin(response, `${headOf(SIGNATURE)}${OPENING}${"n".repeat(BATCH_MAX_BYTES)}`);
    const source = sourceOf(await answer);
    expect(await source.next(ALL)).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    response.write(`${"n".repeat(MIB)}"}`);
    response.end(endOf());
    const { rows } = await readAll(source);
    expect(rows.map(([, note]) => (note as string).length)).toEqual([BATCH_MAX_BYTES + MIB]);
    expect(await source.close()).toEqual({ rowCount: 1 });
  });

  test("is announced with the rows before it, and the next such row again", async () => {
    const { answer, response } = await started(await open());
    begin(response, `${headOf(SIGNATURE)}${rowsText(0, 3)},`);
    const writing = writeRow(response, 3 * MIB)
      .then(() => response.write(","))
      .then(() => writeRow(response, 3 * MIB))
      .then(() => response.end(endOf()));
    const source = sourceOf(await answer);
    const batches: RowBatch[] = [];
    do batches.push(await source.next(ALL));
    while (batches.at(-1)!.done !== true);
    await writing;
    expect(batches[0]!.rows).toHaveLength(3);
    expect(batches[0]!.nextRowBytes).toBe(PAGE_MAX_BYTES);
    expect(batches.filter(({ nextRowBytes }) => nextRowBytes !== undefined)).toHaveLength(2);
    expect(batches.flatMap(({ rows }) => rows)).toHaveLength(5);
  });

  test("of 32 MiB is read, and one byte more is refused with what to ask for instead", async () => {
    // With the line end before it, which is counted with it.
    const session = await open();
    const whole = await started(session);
    begin(whole.response, headOf(SIGNATURE));
    const writing = writeRow(whole.response, PAGE_MAX_BYTES - 1).then(() => whole.response.end(endOf().trimStart()));
    const { rows } = await readAll(sourceOf(await whole.answer));
    await writing;
    expect((rows[0]![1] as string).length).toBe(PAGE_MAX_BYTES - OPENING.length - 3);

    const over = await started(session);
    begin(over.response, headOf(SIGNATURE));
    const refused = writeRow(over.response, PAGE_MAX_BYTES, endOf().trimStart());
    const source = sourceOf(await over.answer);
    expect(await failureOf(readAll(source))).toEqual({
      kind: "byte-budget-refusal",
      message:
        "One row of the result is larger than 32 MiB and cannot be read here, so the result was not read further. Select fewer fields, or a part of the largest value, for example with SUBSTR().",
    });
    expect(await cut(over.response)).toBe(true);
    await refused;
  }, 60_000);

  test("of 1,000,000 values is read, and one more is refused", async () => {
    const session = await open();
    // The row and its list are values too.
    const ofItems = (items: number): string => `{"id":[${"1,".repeat(items - 1)}1]}`;
    for (const [items, isRead] of [
      [999_998, true],
      [999_999, false],
    ] as const) {
      const { answer, response } = await started(session);
      begin(response, headOf(SIGNATURE));
      response.end(`${ofItems(items)}${endOf()}`);
      const reading = readAll(sourceOf(await answer));
      if (isRead) expect((await reading).rows).toHaveLength(1);
      else {
        expect(await failureOf(reading)).toEqual({
          kind: "byte-budget-refusal",
          message: expect.stringContaining("more than 1,000,000 values in one row"),
        });
      }
    }
  });

  test("of so many values beside small rows in one part is read, and refused where it is not the first", async () => {
    const session = await open();
    const large = `{"id":[${"1,".repeat(999_000)}1]}`;
    const small = `{"id":1},`.repeat(5_000);
    const { answer, response } = await started(session);
    begin(response, headOf(SIGNATURE));
    response.end(`${large},${small}{"id":2}${endOf()}`);
    expect((await readAll(sourceOf(await answer))).rows).toHaveLength(5_002);
  });

  test("nested deeper than Studio takes a value is refused, and one level less is a value of Studio's", async () => {
    const session = await open();
    const lists = (levels: number): string => `${"[".repeat(levels)}${"]".repeat(levels)}`;
    for (const [row, isRead] of [
      [`{"id":${lists(254)}}`, true],
      [lists(255), true],
      [`{"id":${lists(255)}}`, false],
      [lists(256), false],
      [lists(400_000), false],
    ] as const) {
      const { answer, response } = await started(session, "SELECT RAW t.a FROM t");
      begin(response, headOf('"json"'));
      response.end(`{},${row}${endOf()}`);
      const reading = answer.then(sourceOf).then((source) => readAll(source));
      if (isRead) expect(encodeValue([...(await reading).rows[1]!].filter((cell) => cell !== undefined))).toBeArray();
      else {
        expect(await failureOf(reading)).toEqual({
          kind: "byte-budget-refusal",
          message: expect.stringContaining("nested deeper than 255 lists and objects"),
        });
      }
    }
  });

  test("of letters that take two bytes in memory is read as it is", async () => {
    const { answer, response } = await started(await open());
    const note = "\u20ac".repeat(MIB);
    begin(response, headOf(SIGNATURE));
    response.end(`{"id":1,"note":"${note}"}${endOf()}`);
    const { rows } = await readAll(sourceOf(await answer));
    expect(rows).toEqual([[1, note]]);
  });
});

describe("an answer that is read whole", () => {
  test("of the tree is refused past 1,000,000 values, before they are made", async () => {
    const session = await open();
    const arrived = arrival();
    const listing = failureOf(impl.objects!.tree!(session, { action: "containers" }, context()));
    const response = await arrived;
    begin(response, headOf("null"));
    response.end(`${"0,".repeat(1_000_000)}0${endOf()}`);
    expect(await listing).toEqual({
      kind: "byte-budget-refusal",
      message: expect.stringContaining("more than 1,000,000 values"),
    });
  });
});

/** Whether `promise` is settled once a request sent after it was answered. */
const isSettled = async (promise: Promise<unknown>, session: CouchbaseSession): Promise<boolean> => {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  const arrived = arrival();
  const listing = impl.objects!.tree!(session, { action: "containers" }, context());
  const catalog = await arrived;
  begin(catalog, headOf("null"));
  catalog.end(endOf());
  await listing;
  return settled;
};

/** The end of an answer with `status` and no word of an error. */
const endedWith = (status: string | undefined): string =>
  `\n],\n${status === undefined ? "" : `"status": "${status}",\n`}${METRICS}}\n}\n`;

describe("a status other than success", () => {
  const STATUSES = ["stopped", "timeout", "fatal", "aborted", "closed", "running", "completed", undefined];
  const NOT_ALL = "so its rows are not the whole result";
  const PARTLY = ". The statement may have done a part of its work.";
  const named = (status: string | undefined): string => (status === undefined ? "no status" : `the status "${status}"`);

  for (const status of STATUSES) {
    test(`fails a small result, a large one and a write: ${status}`, async () => {
      const session = await open();
      const kind = status === "timeout" ? "timeout" : "query";
      for (const [statement, words] of [
        ["SELECT 1", ""],
        ["UPDATE t SET a = 1", PARTLY],
      ] as const) {
        const small = await started(session, statement);
        begin(small.response, `${headOf(SIGNATURE)}${rowText(1)}`);
        small.response.end(endedWith(status));
        expect(await failureOf(small.answer)).toEqual({
          kind,
          message: `Couchbase ended the statement with ${named(status)}, ${NOT_ALL}${words}`,
        });
        const large = await begun(session, statement);
        large.response.end(endedWith(status));
        const failure = await failureOf(readAll(large.source));
        expect(failure.message).toContain(`${NOT_ALL}${words}`);
        expect(await failureOf(large.source.next(ALL))).toEqual(failure);
        expect(await large.source.close()).toEqual({});
      }
    });
  }

  test("fails the close that reads a write to its end", async () => {
    const { source, response } = await begun(await open(), WRITE);
    const closing = failureOf(source.close() as Promise<unknown>);
    response.end(endedWith("stopped"));
    expect((await closing).message).toContain(`${NOT_ALL}${PARTLY}`);
  });

  test("fails the tree", async () => {
    const session = await open();
    const arrived = arrival();
    const listing = failureOf(impl.objects!.tree!(session, { action: "containers" }, context()));
    const response = await arrived;
    begin(response, headOf("null"));
    response.end(endedWith("stopped"));
    expect((await listing).message).toContain(NOT_ALL);
  });
});

describe("a write with a row that cannot be read", () => {
  const RAN = " The statement ran to its end, and its other rows were dropped.";

  test("runs to its end before that is said, and nothing else of it is read", async () => {
    const session = await open();
    for (const [row, words] of [
      [`{"id":[${"1,".repeat(1_000_001)}1]}`, "values in one row"],
      [`{"id":${"[".repeat(300)}${"]".repeat(300)}}`, "nested deeper"],
      [`{"id":"${"n".repeat(33 * MIB)}"}`, "larger than 32 MiB"],
    ] as const) {
      const { source, response } = await begun(session, WRITE);
      const reading = failureOf(readAll(source));
      if (!response.write(`,\n${row},`)) await once(response, "drain");
      expect(await isSettled(reading, session)).toBe(false);
      expect(response.destroyed).toBe(false);
      // No JSON, which nobody parses any more.
      response.write(`${"nope,".repeat(1_000)}{"a":"\\"]"}`);
      response.end(endOf());
      const failure = await reading;
      expect(failure).toEqual({ kind: "byte-budget-refusal", message: expect.stringContaining(words) });
      expect(failure.message).toEndWith(RAN);
      expect(response.writableFinished).toBe(true);
      expect(await failureOf(source.next(ALL))).toEqual(failure);
      expect(await source.close()).toEqual({});
    }
  }, 30_000);

  test("fails with what the statement itself failed with, where it did", async () => {
    const { source, response } = await begun(await open(), WRITE);
    const reading = failureOf(readAll(source));
    response.write(`,\n{"id":[${"1,".repeat(1_000_001)}1]}`);
    response.end(endedWith("stopped"));
    expect((await reading).message).toContain('the status "stopped"');
  });

  test("a close reads past such a row, and counts it", async () => {
    const { source, response } = await begun(await open(), WRITE);
    const closing = source.close();
    response.write(`,\n{"id":[${"1,".repeat(1_000_001)}1]},{"id":"${"n".repeat(33 * MIB)}"}`);
    response.end(endOf());
    expect(await closing).toEqual({ rowCount: 302 });
  }, 30_000);

  test("a statement that only reads is closed at once", async () => {
    const { source, response } = await begun(await open());
    const reading = failureOf(readAll(source));
    response.write(`,\n{"id":[${"1,".repeat(1_000_001)}1]},`);
    const { message } = await reading;
    expect(message).toContain("values in one row");
    expect(message).not.toContain("ran to its end");
    expect(await cut(response)).toBe(true);
  });
});

describe("rows of a write that were dropped", () => {
  const REASONS = {
    cancelled: "The call was cancelled after the statement was sent. The statement ran to its end",
    timeout: "The call's time ended before the statement did. The statement ran to its end",
    closed: "The connection was closed after the statement was sent. The statement ran to its end",
  };

  for (const how of ["cancelled", "timeout", "closed"] as const) {
    test(`fail the read after them, however late it comes, and are not counted: ${how}`, async () => {
      const session = await open();
      const call = new AbortController();
      const { source, response } = await begun(session, WRITE, context(call.signal));
      // Every row that came is read, so that nothing waits when the end comes.
      for (let read = 0; read < 299;) read += (await source.next(ALL)).rows.length;
      if (how === "cancelled") call.abort();
      else if (how === "timeout") call.abort(new DOMException("late", "TimeoutError"));
      const closing = how === "closed" ? impl.close(session, context()) : undefined;
      response.write(`,\n${rowsText(300, 900)}`);
      response.end(endOf());
      if (closing === undefined) await cutOrDone(response, session);
      await closing;

      const failure = await failureOf(source.next(ALL));
      expect(failure).toEqual({
        kind: how === "timeout" ? "timeout" : "cancelled",
        message: expect.stringContaining(REASONS[how]),
      });
      expect(await failureOf(source.next(ALL))).toEqual(failure);
      expect(await source.close()).toEqual({});
    });
  }

  test("a close that reads to the end counts all of them, also where its call is given up on the way", async () => {
    const call = new AbortController();
    const { source, response } = await begun(await open(), WRITE, context(call.signal));
    const closing = source.close();
    call.abort();
    response.write(`,\n${rowsText(300, 900)}`);
    response.end(endOf());
    expect(await closing).toEqual({ rowCount: 900 });
  });

  test("are not counted by a close that comes after them", async () => {
    const session = await open();
    const call = new AbortController();
    const { source, response } = await begun(session, WRITE, context(call.signal));
    call.abort();
    response.end(`,\n${rowsText(300, 900)}${endOf()}`);
    await cutOrDone(response, session);
    expect(await source.close()).toEqual({});
  });

  test("a write that failed says nothing more at its close", async () => {
    const { source, response } = await begun(await open(), WRITE);
    response.end('\n],\n"errors": [{"code": 12009, "msg": "DML Error"}],\n"status": "errors"}');
    expect((await failureOf(readAll(source))).message).toContain("DML Error");
    expect(await source.close()).toEqual({});
  });

  test("a result whose last rows bring too many fields is not counted at its close", async () => {
    const { source, response } = await begun(await open(), WRITE.replace("META().id", "t.*"));
    const { answer, response: wild } = await started(sessions[0]!, "SELECT t.* FROM t");
    response.end(endOf());
    begin(wild, `${headOf('{"*":"*"}')}${rowsText(0, 300)}`);
    const open_ = sourceOf(await answer);
    const fields = Array.from({ length: ANSWER_LIST_MAX.columns + 1 }, (_, at) => `"${at}x":0`).join(",");
    wild.end(`,{${fields}}${endOf()}`);
    expect((await failureOf(readAll(open_))).kind).toBe("byte-budget-refusal");
    expect(await open_.close()).toEqual({});
    await source.close();
  });
});

/** Waits until the client read `response` whole, which leaves its socket to the next statement or closes it. */
async function cutOrDone(response: ServerResponse, session: CouchbaseSession): Promise<void> {
  if (!response.writableFinished) await once(response, "finish");
  const { answers: open } = session.transport as unknown as { answers: ReadonlySet<unknown> };
  while (open.size > 0) await new Promise((resolve) => setImmediate(resolve));
}

describe("the time of a statement that waited in line", () => {
  const eight = (session: CouchbaseSession) => Promise.all(Array.from({ length: 8 }, () => begun(session)));
  const limitOf = (body: Record<string, unknown> | undefined): number => Number.parseInt(String(body?.timeout), 10);

  test("is what its call has left when it is sent, for a write and for a query", async () => {
    for (const statement of [WRITE, "SELECT 9"]) {
      const session = await open();
      const waiting = await eight(session);
      const answer = execute(session, statement, context(undefined, 20_000));
      await Bun.sleep(300);
      const arrived = arrival();
      await waiting[0]!.source.close();
      const response = await arrived;
      const limit = limitOf(server.queryBodies().at(-1));
      expect(limit).toBeLessThanOrEqual(19_700);
      expect(limit).toBeGreaterThan(15_000);
      begin(response, headOf("null"));
      response.end(endOf());
      await answer;
    }
  });

  test("is too little for a write below a second, which is not sent and says so", async () => {
    const session = await open();
    const waiting = await eight(session);
    const write = failureOf(execute(session, WRITE, context(undefined, 900)));
    const query = execute(session, "SELECT 9", context(undefined, 900));
    expect(await isSettled(write, session)).toBe(false);
    const arrived = arrival();
    await waiting[0]!.source.close();
    expect(await write).toEqual({
      kind: "timeout",
      message: expect.stringContaining("less than 1 second of its time was left then, so it was not sent"),
    });
    // The place it did not use is the next one's.
    const response = await arrived;
    expect(server.queryBodies().at(-1)!.statement).toBe("SELECT 9");
    begin(response, headOf("null"));
    response.end(endOf());
    await query;
  });

  test("is no reason to refuse a write that did not wait", async () => {
    const { answer, response } = await started(await open(), "DELETE FROM t", context(undefined, 500));
    begin(response, headOf("null"));
    response.end(endOf());
    await answer;
  });

  test("a write is waited for past its limit, for the server's own words", async () => {
    const { answer, response } = await started(await open(), "DELETE FROM t", context(undefined, 40));
    await Bun.sleep(300);
    begin(response, headOf("null"));
    response.end('\n],\n"errors": [{"code": 1080, "msg": "Timeout 40ms exceeded"}],\n"status": "timeout"}');
    expect((await failureOf(answer)).message).toContain("Timeout 40ms exceeded");
  });

  test("of more than 24 days ends no write at once", async () => {
    const { answer, response } = await started(await open(), "DELETE FROM t", context(undefined, 2 ** 32));
    await Bun.sleep(50);
    begin(response, headOf("null"));
    response.end(endOf());
    await answer;
  });

  test("a large result's time is the one until its first rows came", async () => {
    const { answer, response } = await started(await open());
    await Bun.sleep(60);
    begin(response, `${headOf(SIGNATURE)}${rowsText(0, 300)}`);
    expect((await answer).executionTimeMs).toBeGreaterThan(40);
  });
});

describe("what a result leaves", () => {
  test("a small result says that a row has text where it had a list", async () => {
    const session = await open();
    const { answer, response } = await started(session, "SELECT RAW t.list FROM t");
    // Its last bytes come at once, so that it is not announced as a large row before it is there.
    begin(response, `${headOf('"array"')}[[${"0,".repeat(BATCH_MAX_BYTES / 2 - 500)}`);
    expect(await isSettled(answer, session)).toBe(false);
    response.end(`${"0,".repeat(1_000)}0]]${endOf()}`);
    const { results, warnings } = await answer;
    expect(results[0]!.rowCount).toBe(1);
    expect(warnings.map(({ message }) => message)).toEqual([expect.stringContaining('"__value"')]);
  });

  test("a statement the server refused outright fails with its words", async () => {
    const { answer, response } = await started(await open(), "SELEC");
    response.writeHead(400, { "content-type": "application/json" });
    response.end('{"errors": [{"code": 3000, "msg": "syntax error"}], "status": "fatal"}');
    expect(await failureOf(answer)).toEqual({ kind: "query", message: expect.stringContaining("syntax error") });
  });

  test("a read that waits when its result is closed is told that, and so is every one after it", async () => {
    const session = await open();
    const { answer, response } = await started(session);
    begin(response, headOf(SIGNATURE));
    answer.catch(() => {});
    const { answers: open_ } = session.transport as unknown as { answers: ReadonlySet<CouchbaseAnswer> };
    const [result] = open_;
    await result!.close();
    const failure = await failureOf(answer);
    expect(failure.message).toBe("Couchbase request failed: The result was closed, so no more of it is read");
    await expect(result!.read()).rejects.toThrow(failure.message);
  });

  test("nothing in its session once it ended, and no socket once that closed", async () => {
    const session = await open();
    const { source, response } = await begun(session);
    const closed = once(response.socket!, "close");
    response.end(endOf());
    await readAll(source);
    expect((session.transport as unknown as { answers: ReadonlySet<unknown> }).answers.size).toBe(0);
    await impl.close(session, context());
    await closed;
  });

  test("a query that names an object's members with calls ends at once", async () => {
    const { source, response } = await begun(await open(), 'SELECT {"id": META(t).id} AS a FROM t');
    expect(source.runsWhole).toBeUndefined();
    expect(await source.close()).toEqual({});
    expect(await cut(response)).toBe(true);
  });
});
