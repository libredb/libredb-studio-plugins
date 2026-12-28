/**
 * A reply read from the server as Studio asks for it, over the real ioredis and a RESP peer that sends no faster than
 * it is read (tests/helpers/resp-peer.ts): how much of a large reply is taken, what a page that is full early does to
 * its connection, what is not read at all, and who tells a failure.
 *
 * A reply that ends within its first part is answered whole, which the package's other tests hold.
 */
import type { Socket } from "node:net";
import { afterEach, describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  CONNECTION_REUSE_MAX_BYTES,
  defineProvider,
  type ExecuteAnswer,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  type TreeAnswerOf,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { REDIS_FUNCTIONS } from "../../src/functions";
import { redisProviderImpl } from "../../src/provider";
import { RUN_CONNECTIONS_MAX } from "../../src/run-connections";
import { ROW_MAX_BYTES } from "../../src/run-reply";
import { fakeCall, openContext, realCall, refusalOf, rejection } from "../helpers/served";
import { type RespHandler, RespPeer, type RespReply } from "../helpers/resp-peer";

const MIB = 1_048_576;
/** What the kernel's buffers of a loopback connection may hold of a reply nobody reads, both sides together. */
const ON_ITS_WAY = 12 * MIB;

const cleanups: (() => Promise<unknown>)[] = [];
const escaped: unknown[] = [];
const onEscape = (reason: unknown): void => void escaped.push(reason);
process.on("unhandledRejection", onEscape);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
    await cleanup();
  }
  expect(escaped.splice(0)).toEqual([]);
});

/** A call of thirty seconds that the test can stop. */
function stoppable(): { readonly ctx: CallContext; stop(): void } {
  const { controller, ...ctx } = fakeCall(Date.now() + 30_000);
  return { ctx, stop: () => controller.abort() };
}

/** The served record on a session with a peer that answers with `handler`. */
async function opened(handler: RespHandler) {
  const peer = await RespPeer.start(handler);
  cleanups.push(() => peer.close());
  const provider = serve(defineProvider(manifest, redisProviderImpl(), REDIS_FUNCTIONS));
  const { handle } = await provider.open(openContext({ host: "127.0.0.1", port: peer.port }, undefined, realCall()));
  let open = true;
  const close = async (): Promise<void> => {
    if (open) await provider.close(handle, realCall());
    open = false;
  };
  cleanups.push(close);
  return {
    peer,
    close,
    execute: (statement: string, ctx: CallContext = realCall(), scope?: string): Promise<ExecuteAnswer> =>
      provider.console.execute(
        handle,
        { statement, page: { unlimited: true }, ...(scope === undefined ? {} : { scope }) },
        ctx,
      ),
    endScope: (scope: string) => provider.console.endScope?.(handle, { scope }, realCall()),
    databases: async () => {
      const answer = await provider.objects?.tree?.(handle, { action: "containers" }, realCall());
      return (answer as TreeAnswerOf<"containers">).containers;
    },
  };
}

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0] as ResultSource;

/** One page of the answer, at most `maxRows` rows of it, which closes its source. */
function pageOf(
  answer: ExecuteAnswer,
  maxRows = Number.MAX_SAFE_INTEGER,
  ctx: CallContext = realCall(),
): Promise<Page> {
  return pumpPage(sourceOf(answer), { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES }, ctx);
}

/** Settles once `holds` is true, looked at each time the event loop turned, or fails after ten seconds. */
async function until(holds: () => boolean): Promise<void> {
  const end = performance.now() + 10_000;
  while (!holds()) {
    if (performance.now() > end) throw new Error("what the test waited for did not come");
    // oxlint-disable-next-line no-await-in-loop -- the peer's or the socket's next step is waited for.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Settles once this side knows of a connection the peer closed: its own event comes some turns after the peer's. */
async function closedHereToo(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one turn of the event loop after the other.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const bulk = (text: string): string => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

/** A list of `count` texts of `bytes` bytes each, made as it is sent. */
function* list(count: number, bytes: number): Generator<string> {
  yield `*${count}\r\n`;
  const each = Math.max(1, Math.floor(65_536 / bytes));
  const element = bulk("x".repeat(bytes));
  for (let left = count; left > 0; left -= each) yield element.repeat(Math.min(left, each));
}

/** A text of `bytes` bytes, made as it is sent. */
function* text(bytes: number): Generator<string | Buffer> {
  yield `$${bytes}\r\n`;
  const part = Buffer.alloc(65_536, "x");
  for (let left = bytes; left > 0; left -= part.length) yield part.subarray(0, Math.min(left, part.length));
  yield "\r\n";
}

/** Answers each command by its first word. */
const answers =
  (
    replies: Record<string, (words: readonly string[], socket: Socket) => RespReply | Promise<RespReply>>,
  ): RespHandler =>
  (words, socket) =>
    replies[words[0]!.toUpperCase()]?.(words, socket);

const PONG = { PING: () => ({ status: "PONG" }) };
const CONFIG = { CONFIG: () => ["databases", "2"] };
const pong = async (execute: (statement: string) => Promise<ExecuteAnswer>): Promise<unknown> =>
  (await pageOf(await execute("PING"))).rows;

describe("a large reply", () => {
  test("is read as it is asked for, its count said at once, and every other command answers meanwhile", async () => {
    const count = 64 * 1024;
    const { peer, execute, databases } = await opened(
      answers({ LRANGE: () => ({ raw: list(count, 1024) }), ...PONG, ...CONFIG }),
    );
    const answer = await execute("LRANGE l 0 -1");
    const source = sourceOf(answer);
    expect(source.rowCount).toBe(count);
    expect(source.runsWhole).toBe(true);
    expect(source.sparseRows).toBeUndefined();
    expect(source.columns).toEqual([{ name: "index" }, { name: "value" }]);
    expect(await pong(execute)).toEqual([["PONG"]]);
    expect(await databases()).toHaveLength(2);
    expect(peer.written).toBeLessThan(ON_ITS_WAY);
    const page = await pageOf(answer);
    expect(page.end).toBe("byte-limit");
    expect(page.rows[0]).toEqual([1, "x".repeat(1024)]);
    expect(page.rows.at(-1)?.[0]).toBe(page.rows.length);
    expect(page.bytes).toBeGreaterThan(PAGE_MAX_BYTES - 2048);
    expect(peer.written).toBeLessThan(PAGE_MAX_BYTES + ON_ITS_WAY);
  });

  test("answers all of its rows in order to a reader that asks for them", async () => {
    const { execute } = await opened(
      answers({
        HGETALL: () => ({
          raw: (function* () {
            yield "*400000\r\n";
            for (let at = 0; at < 200_000; at += 1) yield `${bulk(`f${at}`)}${bulk(`v${at}`)}`;
          })(),
        }),
      }),
    );
    const answer = await execute("HGETALL h");
    expect(sourceOf(answer).rowCount).toBe(200_000);
    const { rows, end } = await pageOf(answer);
    expect(end).toBe("done");
    expect(rows).toHaveLength(200_000);
    expect(rows.every(([field, value], at) => field === `f${at}` && value === `v${at}`)).toBe(true);
  });

  test("whose page is full early is dropped, and its connection answers the next run", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: () => ({ raw: list(2_000, 1024) }), ...PONG }));
    const page = await pageOf(await execute("LRANGE l 0 -1"), 10);
    expect(page.rows).toHaveLength(10);
    expect(page.sourceEnd).toEqual({});
    expect(await pong(execute)).toEqual([["PONG"]]);
    // The session's own client and one for its runs.
    expect(peer.connections).toBe(2);
    expect(peer.open).toBe(2);
  });

  test("whose page is full early is not read to its end where that is long: its connection is closed", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: () => ({ raw: list(64 * 1024, 1024) }), ...PONG }));
    await pageOf(await execute("LRANGE l 0 -1"), 10);
    await until(() => peer.open === 1);
    expect(peer.written).toBeLessThan(CONNECTION_REUSE_MAX_BYTES + ON_ITS_WAY);
    expect(await pong(execute)).toEqual([["PONG"]]);
    expect(peer.connections).toBe(3);
  });

  test("read to its end past what a connection is used again for closes it", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: () => ({ raw: list(6 * 1024, 1024) }), ...PONG }));
    expect((await pageOf(await execute("LRANGE l 0 -1"))).end).toBe("done");
    await until(() => peer.open === 1);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });
});

describe("a large value", () => {
  /** A pull of the most rows, which says whether it reads the size of a row still to come. */
  const pull = (source: ResultSource, readsNextRowBytes: boolean) =>
    source.next({
      maxRows: 100,
      maxBytes: BATCH_MAX_BYTES,
      measure: (row) => JSON.stringify(row).length,
      ...(readsNextRowBytes ? { readsNextRowBytes } : {}),
    });

  test("is announced with its size before it is read, and read once it is asked for", async () => {
    const size = 30 * MIB;
    const { peer, execute } = await opened(answers({ GET: () => ({ raw: text(size) }) }));
    const source = sourceOf(await execute("GET k"));
    expect(source.rowCount).toBe(1);
    expect(source.columns).toEqual([{ name: "result" }]);
    expect(await pull(source, true)).toEqual({ rows: [], done: false, nextRowBytes: size });
    expect(peer.written).toBeLessThan(ON_ITS_WAY);
    const { rows } = await pull(source, true);
    expect((rows[0]![0] as string).length).toBe(size);
    await source.close();
  });

  test("is answered itself to a reader that does not read sizes", async () => {
    const { execute } = await opened(answers({ GET: () => ({ raw: text(2 * MIB) }) }));
    const source = sourceOf(await execute("GET k"));
    expect((await pull(source, false)).rows.map(([value]) => (value as string).length)).toEqual([2 * MIB]);
    await source.close();
  });

  test("past what is read of one row fails the command, which says it ran and what to ask for, and is not read", async () => {
    const { peer, execute } = await opened(answers({ GET: () => ({ raw: text(400 * MIB) }), ...PONG }));
    expect(refusalOf(await rejection(execute("GET k")))).toEqual({
      kind: "query",
      message:
        "The command ran, and a row of its reply takes 400 MiB or more, where at most 32 MiB of one row are read. Ask for less at once: a part of a value with GETRANGE, a smaller range, or SCAN, HSCAN, SSCAN or ZSCAN with a smaller COUNT.",
    });
    await until(() => peer.open === 1);
    expect(peer.written).toBeLessThan(ON_ITS_WAY);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("past what is read of one row is told once the rows before it were read", async () => {
    const { execute } = await opened(
      answers({ LRANGE: () => ({ raw: ["*3\r\n", bulk("a"), bulk("b"), `$${ROW_MAX_BYTES + 1}\r\n`, "xx"] }) }),
    );
    const source = sourceOf(await execute("LRANGE l 0 -1"));
    const before = await pull(source, true);
    expect(before.rows).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(before.nextRowBytes).toBe(ROW_MAX_BYTES + 1);
    expect(refusalOf(await rejection(pull(source, true)))).toMatchObject({ kind: "query" });
    expect(await source.close()).toEqual({});
  });

  test("past what is read of one row is no failure of a page that ends before it", async () => {
    const { execute } = await opened(
      answers({ LRANGE: () => ({ raw: ["*3\r\n", bulk("a"), bulk("b"), `$${ROW_MAX_BYTES + 1}\r\n`, "xx"] }) }),
    );
    const page = await pageOf(await execute("LRANGE l 0 -1"), 2);
    expect(page.rows).toHaveLength(2);
    expect(page.sourceEnd).toEqual({});
  });

  test.each([
    ["of quotes", '"', 20 * MIB],
    ["of control characters", "\u0000", 6 * MIB],
  ])(
    "%s that the answer writes larger than a page holds is refused with what to ask for",
    async (_what, char, size) => {
      const { execute } = await opened(
        answers({ GET: () => ({ raw: [`$${size}\r\n`, Buffer.alloc(size, char), "\r\n"] }), ...PONG }),
      );
      const source = sourceOf(await execute("GET k"));
      expect((await pull(source, true)).nextRowBytes).toBe(size);
      expect((await rejection(pull(source, true))).message).toMatch(
        /^The command ran, and a row of its reply takes (?:41|36|37) MiB or more, where at most 32 MiB of one row are read\. Ask for less at once: a part of a value with GETRANGE,/,
      );
      await source.close();
      expect(await pong(execute)).toEqual([["PONG"]]);
    },
  );

  test("that a page just holds is answered", async () => {
    const size = ROW_MAX_BYTES - '[""]'.length;
    const { execute } = await opened(answers({ GET: () => ({ raw: text(size) }) }));
    const { rows, bytes, end } = await pageOf(await execute("GET k"));
    // The page is full with it, so it ends there.
    expect([(rows[0]![0] as string).length, bytes, end]).toEqual([size, PAGE_MAX_BYTES, "byte-limit"]);
  });
});

describe("a list inside a list", () => {
  /** The row of a script's reply `[<list>]`, whose bytes come as `raw` says. */
  async function rowOf(raw: Iterable<string | Buffer>): Promise<readonly unknown[]> {
    const { execute } = await opened(answers({ EVAL: () => ({ raw }) }));
    const { rows } = await pageOf(await execute("EVAL s 0"));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  test("is written as its JSON whatever it holds, as many values as a page has room for", async () => {
    const count = 3_000_000;
    const [index, json] = await rowOf(
      (function* () {
        yield `*1\r\n*3\r\n${bulk('a"\u0000é')}*0\r\n*${count}\r\n`;
        for (let left = count; left > 0; left -= 10_000) yield ":7\r\n".repeat(10_000);
      })(),
    );
    expect(index).toBe(1);
    expect((json as string).slice(0, 24)).toBe('["a\\"\\u0000é",[],[7,7,7,');
    expect((json as string).length).toBe('["a\\"\\u0000é",[],['.length + 2 * count - 1 + "]]".length);
    expect(JSON.parse(json as string)[2]).toHaveLength(count);
  });

  test("whose count alone is more than a page holds is refused before its elements are read", async () => {
    const { execute } = await opened(
      answers({
        EVAL: () => ({ raw: ["*2\r\n", bulk("a"), `*${ROW_MAX_BYTES / 2 + 1}\r\n`, ":1\r\n:2\r\n"] }),
        ...PONG,
      }),
    );
    const page = await pageOf(await execute("EVAL s 0"), 1);
    expect(page.rows).toEqual([[1, "a"]]);
    expect((await rejection(execute("EVAL s 0").then((answer) => pageOf(answer)))).message).toContain(
      "takes 33 MiB or more",
    );
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("says its size once, and fails where it grows past what is read", async () => {
    const element = bulk("x".repeat(MIB));
    const { execute, peer } = await opened(
      answers({
        EVAL: () => ({
          raw: (function* () {
            yield "*1\r\n*400\r\n";
            for (let at = 0; at < 400; at += 1) yield element;
          })(),
        }),
      }),
    );
    const source = sourceOf(await execute("EVAL s 0"));
    const limit = {
      maxRows: 100,
      maxBytes: BATCH_MAX_BYTES,
      measure: (row: readonly unknown[]) => JSON.stringify(row).length,
      readsNextRowBytes: true as const,
    };
    expect((await source.next(limit)).nextRowBytes).toBeGreaterThanOrEqual(MIB);
    expect((await rejection(source.next(limit))).message).toContain("at most 32 MiB of one row are read");
    await source.close();
    expect(peer.written).toBeLessThan(ROW_MAX_BYTES + ON_ITS_WAY);
  });

  test("whose size and excess come together is refused only once it is asked for", async () => {
    const { execute } = await opened(
      answers({ EVAL: () => ({ raw: [`*2\r\n${bulk("a")}*${MIB}\r\n*${ROW_MAX_BYTES}\r\n`] }) }),
    );
    const source = sourceOf(await execute("EVAL s 0"));
    const limit = { maxRows: 1, maxBytes: BATCH_MAX_BYTES, measure: () => 1 };
    expect((await source.next(limit)).rows).toEqual([[1, "a"]]);
    expect((await rejection(source.next(limit))).message).toContain("at most 32 MiB of one row are read");
    await source.close();
  });
});

describe("what a peer sends that no command waits for", () => {
  test.each([
    ["a second reply behind the first", "+OK\r\n+OK\r\n", [["OK"]]],
    ["a second list behind the first", `*1\r\n${bulk("a")}*1\r\n${bulk("b")}`, [[1, "a"]]],
    ["a nil behind the reply", "+OK\r\n$-1\r\n", [["OK"]]],
    ["the start of a line behind the reply", "+OK\r\n?", [["OK"]]],
  ])("%s is no part of the answer, and closes the connection", async (_what, bytes, rows) => {
    const { execute, peer } = await opened(answers({ GET: () => ({ raw: [bytes] }), ...PONG }));
    const answer = await execute("GET k");
    expect(sourceOf(answer).rowCount).toBe(1);
    expect((await pageOf(answer)).rows).toEqual(rows);
    await until(() => peer.open === 1);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("a reply behind an error line fails nothing but its connection", async () => {
    const { execute, peer } = await opened(answers({ GET: () => ({ raw: ["-ERR no\r\n+OK\r\n"] }), ...PONG }));
    expect((await rejection(execute("GET k"))).message).toBe("Redis error: ERR no");
    await until(() => peer.open === 1);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("a nil on a connection nobody uses closes it, and the next read of the session has another", async () => {
    let shared: Socket | undefined;
    const { execute, peer, databases } = await opened((words, socket) => {
      const [command] = words;
      if (command === "PING") return { status: "PONG" };
      if (command !== "CONFIG") return undefined;
      shared = socket;
      return ["databases", "2"];
    });
    expect(await databases()).toHaveLength(2);
    shared!.write("$-1\r\n");
    await until(() => shared!.destroyed);
    expect(await databases()).toHaveLength(2);
    expect(peer.connections).toBe(2);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("nothing more is read of a reply that could not be read, and its connection is closed", async () => {
    // The rest would end the reply: the driver, which failed its command, would be told of an end it does not wait for.
    const { promise: rest, resolve: release } = Promise.withResolvers<string>();
    const { execute, peer } = await opened(
      answers({
        LRANGE: () => ({
          raw: (async function* () {
            yield "*2\r\n$1\r\nabc";
            yield await rest;
          })(),
        }),
        ...PONG,
      }),
    );
    const failed = rejection(execute("LRANGE l 0 -1"));
    expect((await failed).message).toStartWith("Redis error: Expected CRLF after length-prefixed string, got byte 98");
    release("\r\n$1\r\nd\r\n");
    await until(() => peer.open === 1);
    expect(await pong(execute)).toEqual([["PONG"]]);
  });
});

describe("a large stream", () => {
  const entry = (id: number, ...fields: string[]): string =>
    `*2\r\n${bulk(`${id}-0`)}*${fields.length}\r\n${fields.map(bulk).join("")}`;

  test("has the columns of its first entries, and a later field comes as a column of its own", async () => {
    const value = "v".repeat(1000);
    const { execute } = await opened(
      answers({
        XRANGE: () => ({
          raw: (function* () {
            yield "*3000\r\n";
            for (let at = 0; at < 3000; at += 1) {
              yield at < 2000 ? entry(at, "a", value) : entry(at, "id", String(at), "a", value);
            }
          })(),
        }),
      }),
    );
    const answer = await execute("XRANGE s - +");
    const source = sourceOf(answer);
    expect(source.columns).toEqual([{ name: "id" }, { name: "a" }]);
    expect(source.rowCount).toBe(3000);
    expect(source.sparseRows).toBe(true);
    const { rows, newColumns } = await pageOf(answer);
    expect(newColumns).toEqual([{ name: "id (field)" }]);
    expect(rows).toHaveLength(3000);
    expect(rows[0]!.slice(0, 2)).toEqual(["0-0", value]);
    expect(rows[2999]).toEqual(["2999-0", value, "2999"]);
  });

  test("whose first entry is large is answered under its id, and the entry's fields come with it", async () => {
    const { execute } = await opened(
      answers({ XRANGE: () => ({ raw: ["*2\r\n", entry(1, "big", "x".repeat(2 * MIB)), entry(2, "b", "c")] }) }),
    );
    const answer = await execute("XRANGE s - +");
    expect(sourceOf(answer).columns).toEqual([{ name: "id" }]);
    const { rows, newColumns } = await pageOf(answer);
    expect(newColumns?.[0]).toEqual({ name: "big" });
    expect(rows.map(([id]) => id)).toEqual(["1-0", "2-0"]);
    expect(rows[1]![2]).toBe("c");
  });

  test("with an entry that is none past its first part fails the pull, and the connection answers the next run", async () => {
    const { peer, execute } = await opened(
      answers({
        XRANGE: () => ({
          raw: (function* () {
            yield "*1001\r\n";
            for (let at = 0; at < 1000; at += 1) yield entry(at, "a", "v".repeat(1000));
            yield bulk("no entry");
          })(),
        }),
        ...PONG,
      }),
    );
    expect(refusalOf(await rejection(pageOf(await execute("XRANGE s - +"))))).toEqual({
      kind: "query",
      message: 'Redis error: Malformed stream entry: expected [id, [field, value, ...]], received "no entry"',
    });
    expect(await pong(execute)).toEqual([["PONG"]]);
    expect(peer.connections).toBe(2);
  });
});

describe("a run that does not end by itself", () => {
  /** The start of a large list whose rest never comes, or `then`. */
  const cut = (then?: (socket: Socket) => void) => (_words: readonly string[], socket: Socket) => ({
    raw: (async function* () {
      yield "*1000000\r\n";
      yield bulk("x".repeat(1024)).repeat(300);
      then?.(socket);
      await new Promise(() => {});
    })(),
  });

  test("is stopped while its rows wait, which closes its connection", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: cut(), ...PONG }));
    const { ctx, stop } = stoppable();
    const source = sourceOf(await execute("LRANGE l 0 -1", ctx));
    stop();
    await until(() => peer.open === 1);
    expect(await source.close()).toEqual({});
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("is stopped while a pull waits for the server", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: cut() }));
    const { ctx, stop } = stoppable();
    const source = sourceOf(await execute("LRANGE l 0 -1", ctx));
    const limit = { maxRows: 1_000, maxBytes: BATCH_MAX_BYTES, measure: () => 1 };
    // The first pull takes the full queue, and what comes after it never fills one, so the second waits.
    expect((await source.next(limit)).rows.length).toBeGreaterThan(200);
    const refused = rejection(source.next(limit));
    stop();
    expect(refusalOf(await refused)).toMatchObject({ kind: "cancelled" });
    expect(await source.close()).toEqual({});
    await until(() => peer.open === 1);
  });

  test("is stopped while what is left of its reply is dropped", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: cut() }));
    const { ctx, stop } = stoppable();
    const page = pageOf(await execute("LRANGE l 0 -1", ctx), 1, ctx);
    await until(() => peer.written > 300 * 1024);
    stop();
    // Its page was full, and the command had run: nothing failed.
    expect((await page).rows).toHaveLength(1);
    await until(() => peer.open === 1);
  });

  test("is stopped before its reply began, which closes its connection", async () => {
    const { peer, execute } = await opened(
      answers({
        EVAL: () => ({
          raw: (async function* () {
            yield "";
            await new Promise(() => {});
          })(),
        }),
      }),
    );
    const { ctx, stop } = stoppable();
    const run = rejection(execute("EVAL s 0", ctx));
    await until(() => peer.sent("EVAL").length === 1);
    stop();
    expect(refusalOf(await run)).toEqual({
      kind: "cancelled",
      message:
        "The caller stopped the call before Redis answered; the command was sent and may still run on the server.",
    });
    await until(() => peer.open === 1);
  });

  test("whose connection is lost tells it with the next pull, and the next run has another connection", async () => {
    const { execute } = await opened(answers({ LRANGE: cut((socket) => socket.destroy()), ...PONG }));
    const answer = await execute("LRANGE l 0 -1");
    expect(refusalOf(await rejection(pageOf(answer)))).toEqual({
      kind: "query",
      message: "Redis error: Connection is closed.",
    });
    expect(await pong(execute)).toEqual([["PONG"]]);
  });

  test("ends with its session", async () => {
    const { peer, execute, close } = await opened(answers({ LRANGE: cut() }));
    const page = rejection(pageOf(await execute("LRANGE l 0 -1")));
    await close();
    expect(refusalOf(await page)).toMatchObject({ kind: "query" });
    await until(() => peer.open === 0);
  });
});

describe("the runs of one session", () => {
  test("have as many connections as a session may have, and the next waits for one within its own time", async () => {
    const { peer, execute } = await opened(answers({ LRANGE: () => ({ raw: list(1_000, 1024) }), ...PONG }));
    const answers_ = await Promise.all(Array.from({ length: RUN_CONNECTIONS_MAX }, () => execute("LRANGE l 0 -1")));
    expect(peer.connections).toBe(RUN_CONNECTIONS_MAX + 1);
    const late = stoppable();
    const refused = rejection(execute("PING", late.ctx));
    const waits = execute("PING");
    late.stop();
    expect(refusalOf(await refused)).toEqual({
      kind: "cancelled",
      message: "The caller stopped the call before Redis was connected, so nothing was sent.",
    });
    expect(peer.sent("PING")).toEqual([]);
    await pageOf(answers_[0]!);
    expect((await pageOf(await waits)).rows).toEqual([["PONG"]]);
    expect(peer.connections).toBe(RUN_CONNECTIONS_MAX + 1);
    await Promise.all(answers_.slice(1).map((answer) => pageOf(answer, 1)));
  });
});

describe("a read of the package's own", () => {
  test("whose reply is larger than is held of one fails with a sentence, and its connection answers the next", async () => {
    let large = true;
    const { peer, databases } = await opened(
      answers({ CONFIG: () => (large ? { raw: text(17 * MIB) } : ["databases", "2"]) }),
    );
    expect(refusalOf(await rejection(databases()))).toEqual({
      kind: "query",
      message:
        "Redis error: the reply is larger than the 16 MiB that are held of one here. The editor reads a large reply a part at a time.",
    });
    large = false;
    expect(await databases()).toHaveLength(2);
    expect(peer.connections).toBe(1);
  });
});

test("an UNSUBSCRIBE answers the count the driver reads of its replies, and the run after it its own", async () => {
  const { execute, peer } = await opened(
    answers({
      ...PONG,
      UNSUBSCRIBE: () => ({
        raw: ["*3\r\n", bulk("unsubscribe"), bulk("a"), ":0\r\n", "*3\r\n", bulk("unsubscribe"), bulk("b"), ":0\r\n"],
      }),
    }),
  );
  const answer = await execute("UNSUBSCRIBE a b");
  expect(sourceOf(answer).columns).toEqual([{ name: "result" }]);
  expect((await pageOf(answer)).rows).toEqual([["(integer) 0"]]);
  expect(await pong(execute)).toEqual([["PONG"]]);
  expect(peer.connections).toBe(2);
});

test("a MULTI left open is its scope's alone, whose end discards it", async () => {
  const queued = new Set<Socket>();
  const { execute, endScope, peer } = await opened(
    answers({
      MULTI: (_words, socket) => {
        queued.add(socket);
        return { status: "OK" };
      },
      DISCARD: (_words, socket) => (queued.delete(socket) ? { status: "OK" } : { error: "ERR DISCARD without MULTI" }),
      PING: (_words, socket) => ({ status: queued.has(socket) ? "QUEUED" : "PONG" }),
    }),
  );
  const ping = async (scope: string): Promise<unknown> => (await pageOf(await execute("PING", realCall(), scope))).rows;
  await pageOf(await execute("MULTI", realCall(), "one"));
  expect(await ping("one")).toEqual([["QUEUED"]]);
  expect(await ping("two")).toEqual([["PONG"]]);
  expect(await endScope("two")).toEqual({ openTransaction: "none" });
  expect(await ping("one")).toEqual([["QUEUED"]]);
  expect(await endScope("one")).toEqual({ openTransaction: "rolled-back" });
  expect(await ping("one")).toEqual([["PONG"]]);
  // Both connections serve later runs, that of the ended MULTI as well.
  await Promise.all([ping("one"), ping("two")]);
  expect(peer.connections).toBe(3);
});

test("an EXEC the server refuses leaves the MULTI to its scope, whose next run is in it", async () => {
  const queued = new Set<Socket>();
  const { execute, endScope, peer } = await opened(
    answers({
      MULTI: (_words, socket) => {
        queued.add(socket);
        return { status: "OK" };
      },
      EXEC: () => ({ error: "NOPERM User lab has no permissions to run the 'exec' command" }),
      DISCARD: (_words, socket) => (queued.delete(socket) ? { status: "OK" } : { error: "ERR DISCARD without MULTI" }),
      PING: (_words, socket) => ({ status: queued.has(socket) ? "QUEUED" : "PONG" }),
    }),
  );
  await pageOf(await execute("MULTI", realCall(), "one"));
  expect(refusalOf(await rejection(execute("EXEC", realCall(), "one"))).message).toContain("NOPERM");
  expect((await pageOf(await execute("PING", realCall(), "one"))).rows).toEqual([["QUEUED"]]);
  expect(await endScope("one")).toEqual({ openTransaction: "rolled-back" });
  expect(queued.size).toBe(0);
  expect(peer.sent("DISCARD")).toHaveLength(1);
});

describe("the keys a run watches", () => {
  /** A server that tells what each connection watches, whose `EXEC` answers that, or `refusal` where it is given. */
  async function watching(refusal?: string) {
    const watched = new Map<Socket, string[]>();
    const queued = new Set<Socket>();
    const on = await opened(
      answers({
        PING: (_words, socket) => ({ status: queued.has(socket) ? "QUEUED" : "PONG" }),
        WATCH: (words, socket) => {
          watched.set(socket, [...(watched.get(socket) ?? []), ...words.slice(1)]);
          return { status: "OK" };
        },
        UNWATCH: (_words, socket) => {
          watched.delete(socket);
          return { status: "OK" };
        },
        MULTI: (_words, socket) => {
          queued.add(socket);
          return { status: "OK" };
        },
        DISCARD: () => ({ status: "OK" }),
        EXEC: (_words, socket) => {
          queued.delete(socket);
          return refusal === undefined ? [(watched.get(socket) ?? []).join(" ")] : { error: refusal };
        },
        GET: () => "v",
        XRANGE: () => ["no entry"],
      }),
    );
    const run = async (command: string, scope?: string) => pageOf(await on.execute(command, realCall(), scope));
    return { ...on, run, watched };
  }

  test("are watched by the later runs of its scope, whatever else runs meanwhile", async () => {
    const { run, peer } = await watching();
    await run("WATCH a", "one");
    await run("PING");
    await run("WATCH b", "one");
    await run("GET a", "one");
    await run("PING", "two");
    await run("MULTI", "one");
    expect((await run("EXEC", "one")).rows).toEqual([[1, "a b"]]);
    // Its own, and the one the two others had: that of the scope was given back with its EXEC.
    expect(peer.connections).toBe(3);
    await run("PING", "one");
    expect(peer.connections).toBe(3);
  });

  test("are watched until its scope ends, which closes the connection and rolls nothing back", async () => {
    const { run, peer, endScope } = await watching();
    await run("WATCH a", "one");
    const before = peer.commands.length;
    expect(await endScope("one")).toEqual({ openTransaction: "none" });
    await until(() => peer.open === 1);
    expect(peer.commands.slice(before)).toEqual([]);
    await run("MULTI", "one");
    expect((await run("EXEC", "one")).rows).toEqual([[1, ""]]);
  });

  test("are let go of by UNWATCH, whose connection the next run uses", async () => {
    const { run, peer, endScope } = await watching();
    await run("WATCH a", "one");
    await run("UNWATCH", "one");
    await run("PING", "two");
    expect(peer.connections).toBe(2);
    expect(await endScope("one")).toEqual({ openTransaction: "none" });
    expect(peer.open).toBe(2);
  });

  test("are no more than the MULTI after them, which an UNWATCH in it does not end", async () => {
    const { run, endScope } = await watching();
    await run("WATCH a", "one");
    await run("MULTI", "one");
    await run("UNWATCH", "one");
    expect((await run("PING", "one")).rows).toEqual([["QUEUED"]]);
    expect(await endScope("one")).toEqual({ openTransaction: "rolled-back" });
  });

  test("after an EXEC that discarded its MULTI are its scope's alone too, whose end closes the connection", async () => {
    const { run, execute, peer, endScope } = await watching(
      "EXECABORT Transaction discarded because of previous errors.",
    );
    await run("MULTI", "one");
    await rejection(execute("EXEC", realCall(), "one"));
    await run("WATCH a", "one");
    expect(await endScope("one")).toEqual({ openTransaction: "none" });
    await until(() => peer.open === 1);
  });

  test("whose reply of a later run cannot be read are watched no more, and the scope is told", async () => {
    const { run, execute, endScope } = await watching();
    await run("WATCH a", "one");
    const failed = refusalOf(await rejection(execute("XRANGE s - +", realCall(), "one")));
    expect(failed.message).toStartWith("Redis error: Malformed stream entry");
    expect(refusalOf(await rejection(execute("MULTI", realCall(), "one"))).kind).toBe("refused-before-send");
    expect(await endScope("one")).toEqual({ openTransaction: "none" });
  });

  test("without a scope are watched by no later run, and the answer says how long they are", async () => {
    const { execute, peer } = await watching();
    const answer = await execute("WATCH a");
    expect(answer.warnings).toEqual([
      {
        message:
          "The keys are watched only until this run ends, so this WATCH guards no later run. A script sent with EVAL reads and writes its keys in one step.",
      },
    ]);
    await pageOf(answer);
    await until(() => peer.open === 1);
    expect((await execute("PING")).warnings).toEqual([]);
  });

  test("whose connection is gone are said to be, and what they were to guard is not sent", async () => {
    const { run, execute, peer, endScope, watched } = await watching();
    await run("WATCH a", "one");
    for (const socket of watched.keys()) socket.destroy();
    await closedHereToo();
    expect(refusalOf(await rejection(execute("MULTI", realCall(), "one")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "The connection the keys were watched on is closed, so Redis watches them no more, and nothing was sent.",
    });
    expect(peer.sent("MULTI")).toEqual([]);
    expect(await endScope("one")).toEqual({ openTransaction: "none" });
  });
});

describe("a run in an open MULTI whose connection is closed in the middle of it", () => {
  /** A session with an open `MULTI` in the scope "one", whose `GET` never answers and which answers `replies` beside. */
  async function inMulti(replies: Record<string, () => RespReply> = {}) {
    const { promise: held, resolve: release } = Promise.withResolvers<RespReply>();
    cleanups.push(async () => release(null));
    const on = await opened(answers({ MULTI: () => ({ status: "OK" }), GET: () => held, ...replies }));
    await pageOf(await on.execute("MULTI", realCall(), "one"));
    return on;
  }

  /** Every place of the session is free: as many runs as it may have reach the server at once. */
  async function hasEveryPlace({ peer, execute }: Awaited<ReturnType<typeof opened>>): Promise<void> {
    const before = peer.sent("GET").length;
    const { ctx, stop } = stoppable();
    const runs = Array.from({ length: RUN_CONNECTIONS_MAX }, () => rejection(execute("GET k", ctx)));
    await until(() => peer.sent("GET").length === before + RUN_CONNECTIONS_MAX);
    stop();
    await Promise.all(runs);
  }

  test("leaves the MULTI to its scope, whose next run is not run outside of it, and the end says it is rolled back", async () => {
    const on = await inMulti();
    const { ctx, stop } = stoppable();
    const stopped = rejection(on.execute("GET k", ctx, "one"));
    await until(() => on.peer.sent("GET").length === 1);
    stop();
    await stopped;
    expect(refusalOf(await rejection(on.execute("SET k v", realCall(), "one")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "The connection this MULTI was open on is closed, and Redis dropped what it had queued, so nothing was sent.",
    });
    expect(on.peer.sent("SET")).toEqual([]);
    expect(await on.endScope("one")).toEqual({ openTransaction: "rolled-back" });
    await hasEveryPlace(on);
  });

  test("leaves the MULTI to its scope where its reply could not be read, before the rest of it came", async () => {
    const { promise: rest, resolve: release } = Promise.withResolvers<string>();
    cleanups.push(async () => release(""));
    const on = await inMulti({
      XRANGE: () => ({
        raw: (async function* () {
          yield `*2\r\n${bulk("no entry")}`;
          yield await rest;
        })(),
      }),
    });
    const failed = refusalOf(await rejection(on.execute("XRANGE s - +", realCall(), "one")));
    expect(failed.message).toStartWith("Redis error: Malformed stream entry");
    expect(await on.endScope("one")).toEqual({ openTransaction: "rolled-back" });
    await hasEveryPlace(on);
  });

  test("leaves nothing to its scope where it was the EXEC, whose reply was not read to its end", async () => {
    const on = await inMulti({
      EXEC: () => ({
        raw: (function* () {
          yield "*1\r\n";
          yield* text(ROW_MAX_BYTES + 1);
        })(),
      }),
    });
    expect(refusalOf(await rejection(on.execute("EXEC", realCall(), "one"))).message).toStartWith("The command ran, ");
    expect(await on.endScope("one")).toEqual({ openTransaction: "none" });
    await hasEveryPlace(on);
  });
});
