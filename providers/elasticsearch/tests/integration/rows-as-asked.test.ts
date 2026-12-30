/**
 * A result read from the cluster as Studio asks for it, over the package's own transport and a loopback listener that
 * writes no faster than its socket is read: how much of a large result is taken, when the page after one is asked for,
 * and what a page that is full early leaves behind. The calls are the record's, so every batch and every close is read
 * as Studio's host reads it. tests/unit/statement-answer.test.ts cuts every kind of page at every byte.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import type { LookupFunction } from "node:net";
import {
  type BatchLimit,
  type CallContext,
  encodedRowBytes,
  type ExecuteAnswer,
  PAGE_MAX_BYTES,
  type ResultSource,
  type RowBatch,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import record from "../../src/index";
import { type ScriptedAnswer, type ScriptedServer, startScriptedServer } from "../helpers/scripted-server";
import { drained } from "../helpers/statement-rows";

const MIB = 1_048_576;
/** Rows of about 1 KiB on the wire: 256 of them are the first part. */
const FILLER = "x".repeat(1000);
const LIMIT: BatchLimit = {
  maxRows: 1000,
  maxBytes: PAGE_MAX_BYTES,
  measure: encodedRowBytes,
  readsNextRowBytes: true,
};

let server: ScriptedServer;
/** What the statement is answered, page after page, and the bodies the SQL endpoint and the close of a cursor were sent. */
let pages: ScriptedAnswer[];
let asked: Record<string, unknown>[];
let released: unknown[];
const sessions: unknown[] = [];

/** A body written a piece at a time as the socket takes them, and how much of it was. */
interface Written extends Extract<ScriptedAnswer, { write: unknown }> {
  bytes: number;
  /** How its connection ended. */
  readonly over: Promise<"whole" | "cut">;
}

function written(pieces: () => Iterable<string | Promise<void>>): Written {
  const { promise, resolve } = Promise.withResolvers<"whole" | "cut">();
  const answer: Written = {
    bytes: 0,
    over: promise,
    write: (response) => {
      response.once("close", () => resolve(response.writableFinished ? "whole" : "cut"));
      void sent(response);
    },
  };
  async function sent(response: ServerResponse): Promise<void> {
    response.writeHead(200, { "content-type": "application/json" });
    for (const piece of pieces()) {
      if (response.destroyed) return;
      if (typeof piece !== "string") {
        // oxlint-disable-next-line no-await-in-loop -- what comes after it is held back until then.
        await piece;
        continue;
      }
      answer.bytes += piece.length;
      // oxlint-disable-next-line no-await-in-loop -- a piece is written once the socket took the one before.
      if (!response.write(piece)) await taken(response);
    }
    response.end();
  }
  return answer;
}

/** Settles once the socket took what was written, or closed. */
const taken = (response: ServerResponse): Promise<void> =>
  new Promise((resolve) => {
    const settle = (): void => {
      response.off("drain", settle).off("close", settle);
      resolve();
    };
    response.on("drain", settle).on("close", settle);
  });

/** Every host at the loopback address, in both shapes node:net asks for. */
const loopback = ((_host: string, options: { all?: boolean }, callback: (...answer: unknown[]) => void) =>
  options.all === true
    ? callback(null, [{ address: "127.0.0.1", family: 4 }])
    : callback(null, "127.0.0.1", 4)) as unknown as LookupFunction;

const callContext = (signal = AbortSignal.timeout(20_000)): CallContext => ({
  deadline: Date.now() + 20_000,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => loopback },
});

beforeAll(async () => {
  server = await startScriptedServer();
});
afterAll(() => server.close());

beforeEach(() => {
  pages = [];
  asked = [];
  released = [];
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((handle) => record.impl.close(handle, callContext())));
});

describe.each(["elasticsearch", "opensearch"] as const)("%s", (engine) => {
  const [declared, rowsKey] =
    engine === "elasticsearch"
      ? ['{"columns":[{"name":"n","type":"long"},{"name":"t","type":"text"}],"rows":[', "rows"]
      : ['{"schema":[{"name":"n","type":"long"},{"name":"t","type":"text"}],"datarows":[', "datarows"];
  const COLUMNS = [
    { name: "n", type: "long" },
    { name: "t", type: "text" },
  ];

  /** What the open's own statement is answered. */
  let probe: ScriptedAnswer;

  beforeEach(() => {
    probe = { text: `${declared}[1,"one"]]}` };
    server.route = ({ path, body }) => {
      const sent = JSON.parse(body || "{}") as Record<string, unknown>;
      if (path.endsWith("/close")) {
        released.push(sent);
        return { json: { succeeded: true } };
      }
      if (sent.query === "SELECT 1") return probe;
      asked.push(sent);
      return pages.shift() ?? { status: 500, json: {} };
    };
  });

  /** Rows `from` to `to`, in pieces of 64. */
  function* numbered(from: number, to: number): Iterable<string> {
    for (let at = from; at <= to; at += 64) {
      let piece = "";
      for (let n = at; n <= Math.min(to, at + 63); n += 1) piece += `${n === from ? "" : ","}[${n},"${FILLER}"]`;
      yield piece;
    }
  }

  /** A page of rows `from` to `to`: the first declares the columns, and one with a page after it ends in `cursor`. */
  const pageOf = (from: number, to: number, cursor?: string): Written =>
    written(function* () {
      yield from === 1 ? declared : `{"${rowsKey}":[`;
      yield* numbered(from, to);
      yield cursor === undefined ? "]}" : `],"cursor":"${cursor}"}`;
    });

  async function opened() {
    const { handle } = await record.impl.open({
      ...callContext(),
      engine,
      connectionId: "rows-as-asked",
      connection: { host: "127.0.0.1", port: server.port },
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
    sessions.push(handle);
    return (signal?: AbortSignal): Promise<ExecuteAnswer> =>
      record.impl.console.execute(
        handle,
        { statement: "SELECT * FROM t", page: { unlimited: true } },
        callContext(signal),
      ) as Promise<ExecuteAnswer>;
  }

  /** Every row of `source`, which a test closes itself. */
  async function pulled(source: ResultSource): Promise<(readonly unknown[])[]> {
    const rows: (readonly unknown[])[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
      const batch = await source.next(LIMIT);
      rows.push(...batch.rows);
      ({ done } = batch);
    }
    return rows;
  }

  const sourceOf = ({ results }: ExecuteAnswer): ResultSource => results[0]!;

  test("an open releases what the cluster holds for a probe's answer that goes on", async () => {
    probe = pageOf(1, 1000, "c1");

    await opened();

    expect(released).toEqual([{ cursor: "c1" }]);
  });

  test("a large page is answered with its first part, and the cluster keeps the rest until the close", async () => {
    const large = pageOf(1, 32_768, "c1");
    pages = [large];
    const execute = await opened();

    const answer = await execute();
    const source = sourceOf(answer);

    expect([source.columns, source.rowCount]).toEqual([COLUMNS, undefined]);
    // What was read of it and what the sockets on both sides hold, of 32 MiB.
    expect(large.bytes).toBeLessThan(16 * MIB);
    const { rows, done } = await source.next({ ...LIMIT, maxRows: 100 });
    expect([rows.length, rows[0]?.[0], done]).toEqual([100, 1, false]);
    expect(await source.close()).toEqual({});
    // Its cursor stands behind its rows.
    expect([await large.over, asked.length, released]).toEqual(["whole", 1, [{ cursor: "c1" }]]);
  });

  test("the page after one is asked for only once its rows are, and the close says the count", async () => {
    pages = [pageOf(1, 1000, "c1"), pageOf(1001, 2000, "c2"), pageOf(2001, 2500)];
    const execute = await opened();

    const source = sourceOf(await execute());
    const { rows } = await source.next({ ...LIMIT, maxRows: 200 });
    expect([rows.length, asked.length]).toEqual([200, 1]);

    const rest = await drained(source);
    expect([...rows, ...rest.rows].map(([n]) => n)).toEqual(Array.from({ length: 2500 }, (_, at) => at + 1));
    expect(rest.rowCount).toBe(2500);
    expect(asked.slice(1)).toEqual([{ cursor: "c1" }, { cursor: "c2" }]);
    expect(released).toEqual([]);
  });

  test("a page that is full early releases what the cluster holds for the rest", async () => {
    pages = [pageOf(1, 1000, "c1"), pageOf(1001, 2000, "c2")];
    const execute = await opened();
    const source = sourceOf(await execute());

    let count = 0;
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    while (count < 1100) count += (await source.next({ ...LIMIT, maxRows: 1100 - count })).rows.length;
    expect(await source.close()).toEqual({});

    expect([count, asked.length, released]).toEqual([1100, 2, [{ cursor: "c2" }]]);
  });

  test("a result releases its cursor also where eight others hold every socket of the connection", async () => {
    const execute = await opened();
    pages = [pageOf(1, 1000, "c1")];
    const between = sourceOf(await execute());
    for (let count = 0; count < 1000;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
      count += (await between.next({ ...LIMIT, maxRows: 1000 - count })).rows.length;
    }
    // Past its first page's last row, which it reads the end of here. The others' pages do not end before they are let go.
    const { promise: end, resolve: letGo } = Promise.withResolvers<void>();
    pages = Array.from({ length: 8 }, () =>
      written(function* () {
        yield declared;
        yield* numbered(1, 640);
        yield end;
        yield "]}";
      }),
    );
    const waiting = await Promise.all(Array.from({ length: 8 }, async () => sourceOf(await execute())));

    const started = performance.now();
    await between.close();

    expect(released).toEqual([{ cursor: "c1" }]);
    expect(performance.now() - started).toBeLessThan(2500);
    letGo();
    await Promise.all(waiting.map((source) => source.close()));
  });

  test("rows that no page names the columns of are none, however many and large they are", async () => {
    const large = `[1,"${"x".repeat(2 * MIB)}"]`;
    pages = [{ text: `{"${rowsKey}":[${[...numbered(1, 640)].join("")},${large},${large},[2,"b"]]}` }];
    const execute = await opened();

    const source = sourceOf(await execute());
    const batches: RowBatch[] = [];
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    while (batches.at(-1)?.done !== true) batches.push(await source.next(LIMIT));

    expect([source.columns, batches]).toEqual([[], [{ rows: [], done: true }]]);
  });

  test("a result that ends within its first part is answered whole, with its count", async () => {
    pages = [pageOf(1, 40, "c1"), pageOf(41, 60)];
    const execute = await opened();

    const source = sourceOf(await execute());

    expect([source.columns, source.rowCount, asked.length]).toEqual([COLUMNS, 60, 2]);
    expect((await drained(source)).rows).toHaveLength(60);
  });

  test("a result of small rows is answered at 10,000 of them, however few bytes they are", async () => {
    pages = [{ text: `${declared}${"[1,2],".repeat(39_999)}[1,2]]}` }];
    const execute = await opened();

    const source = sourceOf(await execute());

    // 240 KB, under the 256 KiB a first part has.
    expect(source.rowCount).toBeUndefined();
    expect((await drained(source)).rowCount).toBe(40_000);
  });

  test("a value of very many small parts that is all of a result is shown so too", async () => {
    pages = [{ text: `${declared}[1,[${"0,".repeat(600_000)}0]]]}` }];
    const execute = await opened();

    const source = sourceOf(await execute());

    const rows = await pulled(source);

    expect(typeof rows[0]?.[1]).toBe("string");
    expect((await source.close())?.warnings).toEqual([staysTextWarning(["t"])]);
  });

  test("a failure of a later page is the cluster's own, by its kind, and releases the cursor", async () => {
    const refusal = {
      type: "search_context_missing_exception",
      reason: "No search context found",
      details: "No search context found",
    };
    pages = [pageOf(1, 1000, "c1"), { status: 404, json: { error: refusal, status: 404 } }];
    const execute = await opened();
    const source = sourceOf(await execute());

    const failure = await drained(source).catch((error: unknown) => error);

    expect((failure as Error).message).toContain("No search context found");
    expect(Object.getOwnPropertyDescriptor(failure, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "query" });
    expect(released).toEqual([{ cursor: "c1" }]);
  });

  test("a page that is cut is a failure, and never the end of its rows", async () => {
    pages = [
      {
        write: (response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.write([declared, ...numbered(1, 640)].join(""), () => response.destroy());
        },
      },
    ];
    const execute = await opened();

    const failure = await execute()
      .then((answer) => drained(sourceOf(answer)))
      .catch((error: unknown) => error);

    expect(Object.getOwnPropertyDescriptor(failure, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "connection" });
  });

  test("a value of very many small parts is shown as the cluster's text, and the result says in which column", async () => {
    const parts = `[${"0,".repeat(600_000)}0]`;
    pages = [{ text: `${declared}[1,${parts}],[2,[7,8]]]}` }];
    const execute = await opened();
    const source = sourceOf(await execute());

    const rows = await pulled(source);

    expect(rows[0]?.[1] === parts).toBe(true);
    expect(rows[1]).toEqual([2, [7, 8]]);
    expect((await source.close())?.warnings).toEqual([staysTextWarning(["t"])]);
  });

  test("a call that is given up while its rows wait fails the pull after them", async () => {
    const large = pageOf(1, 32_768);
    pages = [large];
    const execute = await opened();
    const stop = new AbortController();
    const source = sourceOf(await execute(stop.signal));

    stop.abort();

    expect(await large.over).toBe("cut");
    const failure = await drained(source).catch((error: unknown) => error);
    expect(Object.getOwnPropertyDescriptor(failure, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "cancelled" });
  });

  test("closed while the page after one is asked for ends that request, and the pull that waits for it", async () => {
    const { promise: arrived, resolve: arrives } = Promise.withResolvers<ServerResponse>();
    pages = [pageOf(1, 1000, "c1"), { write: arrives }];
    const execute = await opened();
    const source = sourceOf(await execute());
    for (let count = 0; count < 1000;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
      count += (await source.next({ ...LIMIT, maxRows: 1000 - count })).rows.length;
    }

    const next = source.next(LIMIT).catch((error: unknown) => error);
    const response = await arrived;
    const cut = new Promise((resolve) => response.once("close", resolve));
    await source.close();

    await cut;
    expect(Object.getOwnPropertyDescriptor(await next, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "cancelled" });
    expect(released).toEqual([{ cursor: "c1" }]);
  });

  test("a call that is given up on a later page still releases the cursor before it", async () => {
    const later = pageOf(1001, 33_768);
    pages = [pageOf(1, 1000, "c1"), later];
    const execute = await opened();
    const stop = new AbortController();
    const source = sourceOf(await execute(stop.signal));
    for (let count = 0; count < 1100;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
      count += (await source.next({ ...LIMIT, maxRows: 1100 - count })).rows.length;
    }

    stop.abort();
    await source.close();

    expect([await later.over, released]).toEqual(["cut", [{ cursor: "c1" }]]);
  });

  test("a row that is large by itself is announced before it is read, also as the first one", async () => {
    const large = written(function* () {
      yield `${declared}[1,"`;
      for (let at = 0; at < 30; at += 1) yield "x".repeat(MIB);
      yield '"],[2,"two"]]}';
    });
    pages = [large];
    const execute = await opened();

    const source = sourceOf(await execute());
    const saidOf = ({ rows, ...said }: RowBatch) => ({ rows: rows.map(([n]) => n), ...said });

    expect(saidOf(await source.next(LIMIT))).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(large.bytes).toBeLessThan(16 * MIB);
    const { rows } = await source.next(LIMIT);
    expect([rows.length > 0, String(rows[0]?.[1]).length]).toEqual([true, 30 * MIB]);
    const rest = await drained(source);
    expect([[...rows, ...rest.rows].at(-1), rest.rowCount]).toEqual([[2, "two"], 2]);
  });

  test("a row that is large by itself is announced in the middle of a result too", async () => {
    pages = [
      written(function* () {
        yield declared;
        yield* numbered(1, 1000);
        yield ',[1001,"';
        for (let at = 0; at < 6; at += 1) yield "x".repeat(MIB);
        yield '"],[1002,"two"]]}';
      }),
    ];
    const execute = await opened();

    const source = sourceOf(await execute());
    const batches: RowBatch[] = [];
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    while (batches.at(-1)?.done !== true) batches.push(await source.next(LIMIT));

    const large = batches.findIndex(({ rows }) => rows.some(([n]) => n === 1001));
    expect([batches[large]?.rows[0]?.[0], batches[large - 1]?.nextRowBytes]).toEqual([1001, PAGE_MAX_BYTES]);
    expect(batches.flatMap(({ rows }) => rows.map(([n]) => n))).toEqual(
      Array.from({ length: 1002 }, (_, at) => at + 1),
    );
  });
});
