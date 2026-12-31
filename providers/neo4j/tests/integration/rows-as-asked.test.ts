/**
 * A result read as it is asked for, over the real driver and a small Bolt server (tests/helpers/bolt-server.ts).
 *
 * The other tests hand the Bolt client a fake driver. This one shows that the driver, patched as patches/ says, asks
 * for the package's reader of its messages, and what a server sees of it: a stream that stands still while the rows
 * wait, a RESET or a closed socket where they are not wanted, and a connection used again where little was read.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Socket } from "node:net";
import {
  BATCH_MAX_BYTES,
  CONNECTION_REUSE_MAX_BYTES,
  encodedRowBytes,
  PAGE_MAX_BYTES,
  pumpPage,
  type RowBatch,
} from "@libredb/provider-sdk/calls";
import { createBoltClient } from "../../src/bolt-client";
import { type GraphClient, GraphClientError, type GraphRunOptions, type UnreadRows } from "../../src/client";
import { NEO4J_MONITORING_STATEMENTS } from "../../src/monitoring-reads";
import { type Answer, boltServer } from "../helpers/bolt-server";
import { pack, Raw } from "../helpers/packstream";
import { EDITOR, implOver, type Opening, openContext, callContext, refusalOf, served } from "../helpers/served";

const RUN: GraphRunOptions = { timeoutMs: 30_000, maxRows: 500 };
const cell = new Raw(pack("x".repeat(100_000)));

function* rows(count: number, value: unknown = cell): Generator<readonly unknown[]> {
  for (let index = 0; index < count; index++) yield [index, value];
}

const ANSWERS: Readonly<Record<string, () => Answer>> = {
  SMALL: () => ({ keys: ["i", "v"], rows: rows(3, "a") }),
  LARGE: () => ({ keys: ["i", "v"], rows: rows(400) }),
  "LARGE PAST THE BOUND": () => ({ keys: ["i", "v"], rows: rows(2_000) }),
  "MANY PAST THE BOUND": () => ({ keys: ["i", "v"], rows: rows(100_000, "a") }),
  // 900 KB each, but for the first row.
  "LARGE AFTER A SMALL ONE": () => ({
    keys: ["i", "v"],
    rows: (function* () {
      yield [0, "a"];
      yield* rows(300, new Raw(pack("x".repeat(900_000))));
    })(),
  }),
  GROWING: () => ({
    keys: ["i", "v"],
    rows: (function* () {
      yield* rows(50, new Raw(pack("x".repeat(30_000))));
      yield* rows(2_000, new Raw(pack("x".repeat(300_000))));
    })(),
  }),
  SLOW: () => ({ keys: ["i", "v"], rows: rows(0), endless: true }),
  "LARGE, THEN SLOW": () => ({ keys: ["i", "v"], rows: rows(10), endless: true }),
  "LARGE, THEN FAILS": () => ({
    keys: ["i", "v"],
    rows: rows(30),
    failure: { code: "Neo.ClientError.Statement.ArithmeticError", message: "/ by zero" },
  }),
  "ONE LARGE ROW": () => wide(34, "x".repeat(1_000_000)),
  // 5 MB each, but for the row between them.
  "TWO LARGE ROWS": () => {
    const { keys, rows: one } = wide(6, "x".repeat(900_000));
    return { keys, rows: [...one, keys, ...one] };
  },
  // 11 KB of JSON each, and many times that as values.
  MAPS: () => ({
    keys: ["i", "v"],
    rows: rows(400, new Raw(pack(Array.from({ length: 1_000 }, () => ({ name: 1 }))))),
  }),
  "TOO MANY COLUMNS": () => wide(10_001, 1),
  "ONE LARGE VALUE": () => ({ keys: ["i", "v"], rows: rows(1, new Raw(pack("x".repeat(20_000_000)))) }),
};

/** One record of `count` columns of one value. */
function wide(count: number, value: unknown): Answer {
  const packed = new Raw(pack(value));
  return {
    keys: Array.from({ length: count }, (_, index) => `c${index}`),
    rows: [Array.from({ length: count }, () => packed)],
  };
}

const COMPONENTS = NEO4J_MONITORING_STATEMENTS.components;
/** Statements of a console, which the read policy reads, over the answers above. */
const CONSOLE: Readonly<Record<string, () => Answer>> = {
  [COMPONENTS]: () => ({ keys: ["name", "versions", "edition"], rows: [["Neo4j Kernel", ["5.26.31"], "community"]] }),
  "MATCH (n) RETURN n.i AS i, n.v AS v": ANSWERS.LARGE,
  "MATCH (n) WHERE n.i > 5 RETURN n.i AS i, n.v AS v": ANSWERS["LARGE PAST THE BOUND"],
  "MATCH (n) WHERE n.i > 6 RETURN n.i AS i, n.v AS v": ANSWERS["LARGE, THEN FAILS"],
  "MATCH (n) WHERE n.i > 8 RETURN n.i AS i, n.v AS v": () => wide(50, '{"a":"b"}\n'.repeat(60_000)),
  "MATCH (n) WHERE n.i > 9 RETURN n.i AS i, n.v AS v": () => wide(36, Buffer.alloc(260_000, 0xff)),
  "MATCH (n) WHERE n.i > 7 RETURN n.i AS i, n.v AS v": () => ({
    keys: ["i", "v"],
    rows: (function* () {
      yield* rows(10);
      yield [10, new Raw(pack("x".repeat(2_000_000)))];
    })(),
  }),
};

const opened: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of opened.splice(0)) await close();
});

async function connected(onStatement: (statement: string) => void = () => undefined) {
  const server = await boltServer((statement) => {
    onStatement(statement);
    return ANSWERS[statement]();
  });
  const client: GraphClient = createBoltClient({ uri: server.uri, connectionTimeoutMs: 5_000, userAgent: "test/1.0" });
  opened.push(
    () => client.close(),
    () => server.close(),
  );
  return { client, server };
}

/** Settles once `holds` answers true, which it must within five seconds. */
async function until(holds: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`not within five seconds: ${holds.toString()}`);
    await Bun.sleep(5);
  }
}

/** Settles once the server has written nothing more for a while. */
async function still(records: () => number): Promise<number> {
  for (;;) {
    const before = records();
    await Bun.sleep(100);
    if (records() === before) return before;
  }
}

async function rejection(promise: Promise<unknown>): Promise<GraphClientError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GraphClientError);
  return error as GraphClientError;
}

describe("a result read as it is asked for", () => {
  test("a small one is answered whole, and its connection used again", async () => {
    const { client, server } = await connected();
    for (let i = 0; i < 3; i++) {
      expect(await client.read("SMALL", RUN)).toEqual({
        fields: ["i", "v"],
        rows: [
          [0, "a"],
          [1, "a"],
          [2, "a"],
        ],
        truncated: false,
        warnings: [],
      });
    }
    expect(server.connections).toHaveLength(1);
    expect(server.connections[0].closed).toBe(false);
  });

  test("the server waits while the rows wait, and the rest comes as it is read", async () => {
    const { client, server } = await connected();
    const { rows: first, unread } = await client.read("LARGE", RUN);
    expect(first).toHaveLength(3);
    const waited = await still(() => server.connections[0].records);
    // What the sockets between the two hold, and no more.
    expect(waited).toBeLessThan(200);

    const read: unknown[] = [];
    for (let done = false; !done;) {
      const batch = await unread!.read();
      expect(batch.rows.length).toBeLessThanOrEqual(3);
      read.push(...batch.rows.map(([index]) => index));
      ({ done } = batch);
    }
    expect(read).toEqual(Array.from({ length: 400 }, (_, index) => index));
    expect(await unread!.close()).toEqual({ rowCount: 400 });
    // It read 40 MB, so the connection is not kept.
    await until(() => server.connections[0].closed);
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    expect(server.connections).toHaveLength(2);
  });

  test("a close before the end stops the statement, and a connection that read little is used again", async () => {
    const { client, server } = await connected();
    const { unread } = await client.read("MANY PAST THE BOUND", { ...RUN, maxRows: 50_000 });
    expect(await unread!.close()).toEqual({});
    await unread!.over;
    expect(server.connections[0].resets).toBe(1);
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    expect(server.connections).toHaveLength(1);
  });

  test("a close before the end of a result that read a lot ends its connection", async () => {
    const { client, server } = await connected();
    const { unread } = await client.read("LARGE PAST THE BOUND", { ...RUN, maxRows: 5_000 });
    for (let read = 0; read <= CONNECTION_REUSE_MAX_BYTES; read += 300_000) await unread!.read();
    expect(await unread!.close()).toEqual({});
    await until(() => server.connections[0].closed);
    expect(server.connections[0].records).toBeLessThan(300);
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
  });

  test("the row bound stops the statement and is told at the close", async () => {
    const { client, server } = await connected();
    const { unread } = await client.read("LARGE PAST THE BOUND", { ...RUN, maxRows: 100 });
    let read = 0;
    for (let done = false; !done;) {
      const batch = await unread!.read();
      read += batch.rows.length;
      ({ done } = batch);
    }
    expect(read).toBe(100);
    expect(await unread!.close()).toEqual({ rowCount: 100, boundApplied: true });
    await until(() => server.connections[0].closed);
    expect(server.connections[0].records).toBeLessThan(400);
  });

  test("rows of many values wait by what they take as values, not by their text", async () => {
    const { client } = await connected();
    // By their JSON 24 of them would wait.
    expect((await client.read("MAPS", RUN)).rows).toHaveLength(1);
  });

  test("a bound a small result passes is answered with its rows", async () => {
    const { client, server } = await connected();
    const result = await client.read("MANY PAST THE BOUND", RUN);
    expect(result.rows).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(result.unread).toBeUndefined();
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    expect(server.connections).toHaveLength(1);
  });

  test("every row the bound allows was read: the close waits for what the server says next", async () => {
    const { client } = await connected();
    const past = await client.read("LARGE PAST THE BOUND", { ...RUN, maxRows: 3 });
    expect((await past.unread!.read()).rows).toHaveLength(3);
    expect(await past.unread!.close()).toEqual({ rowCount: 3, boundApplied: true });

    // The server says that the result ended only once the close is waiting for it.
    const { promise: endsAfter, resolve: end } = Promise.withResolvers<void>();
    const server = await boltServer(() => ({ keys: ["i", "v"], rows: rows(3), endsAfter }));
    const other = createBoltClient({ uri: server.uri, connectionTimeoutMs: 5_000, userAgent: "test/1.0" });
    opened.push(
      () => other.close(),
      () => server.close(),
    );
    const { unread } = await other.read("ALL", { ...RUN, maxRows: 3 });
    expect((await unread!.read()).rows).toHaveLength(3);
    const closing = unread!.close();
    end();
    expect(await closing).toEqual({ rowCount: 3 });
    expect(server.connections[0].resets).toBe(0);
  });

  test("a close in the turn that read the result's end leaves nothing running on the pooled connection", async () => {
    // Every timeout set on a socket; the driver sets one to have a silent server's connection lost, and 0 to clear it.
    const timeouts = spyOn(Socket.prototype, "setTimeout");
    try {
      const text = new Raw(pack("x".repeat(10_000)));
      const server = await boltServer(() => ({ keys: ["i", "v"], rows: rows(28, text) }), {
        "connection.recv_timeout_seconds": 60,
      });
      const client = createBoltClient({ uri: server.uri, connectionTimeoutMs: 5_000, userAgent: "test/1.0" });
      opened.push(
        () => client.close(),
        () => server.close(),
      );
      for (let i = 0; i < 3; i++) {
        const { unread } = await client.read("ALL", RUN);
        await still(() => server.connections[0].records);
        await unread!.read();
        await unread!.close();
        await new Promise((resolve) => setImmediate(resolve));
        expect(timeouts.mock.calls.map(([ms]) => ms)).toContain(60_000);
        expect(timeouts.mock.calls.at(-1)![0]).toBe(0);
      }
      expect(server.connections).toHaveLength(1);
      expect(server.connections[0].closed).toBe(false);
    } finally {
      timeouts.mockRestore();
    }
  });

  test("a value too large to answer is withheld with its size", async () => {
    const { client } = await connected();
    expect(await client.read("ONE LARGE VALUE", RUN)).toEqual({
      fields: ["i", "v"],
      rows: [[0, "<value too large: more than 20000001 bytes>"]],
      truncated: false,
      warnings: ["A value in column v was larger than 1 MiB as JSON and was replaced by its size."],
    });
  });

  test("one of too many columns is refused before its first row, and its connection used again", async () => {
    const { client, server } = await connected();
    const failed = client.read("TOO MANY COLUMNS", RUN);
    await expect(failed).rejects.toThrow("The result has 10001 columns, more than the 10000 that are read");
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    expect(server.connections).toHaveLength(1);
  });

  test("a large row is announced, and the server waits with the rest of it until it is asked for", async () => {
    const { client, server } = await connected();
    const { rows: first, unread, warnings } = await client.read("ONE LARGE ROW", RUN);
    expect([first, warnings]).toEqual([[], []]);
    expect(await unread!.read()).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(await still(() => server.connections[0].records)).toBe(0);

    // Its row is too large for a page and keeps what fits, and the warning says why the rest is a size.
    const [row] = (await unread!.read()).rows;
    expect(row.slice(-2)).toEqual(["x".repeat(1_000_000), "<value too large: more than 1000001 bytes>"]);
    expect(await unread!.read()).toEqual({ rows: [], done: true });
    expect(await unread!.close()).toEqual({
      rowCount: 1,
      warnings: [
        {
          message: "A value in column c33 was replaced by its size, since its row was too large to be answered whole.",
        },
      ],
    });
  });

  /** Every batch of a run, each row as the length of its first value. */
  async function batchesOf(unread: UnreadRows): Promise<RowBatch[]> {
    const batches: RowBatch[] = [];
    do {
      const batch = await unread.read();
      batches.push({ ...batch, rows: batch.rows.map(([value]) => [String(value).length]) });
    } while (!batches.at(-1)!.done);
    return batches;
  }

  test("each large row is announced with the rows before it", async () => {
    const { client } = await connected();
    const { unread } = await client.read("TWO LARGE ROWS", RUN);
    expect(await batchesOf(unread!)).toEqual([
      { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES },
      { rows: [[900_000]], done: false },
      { rows: [[2]], done: false, nextRowBytes: PAGE_MAX_BYTES },
      { rows: [[900_000]], done: false },
      { rows: [], done: true },
    ]);
    expect(await unread!.close()).toEqual({ rowCount: 3 });
  });

  test("one past the row bound says that the bound cut the result, and is not announced", async () => {
    const { client, server } = await connected();
    const { unread } = await client.read("TWO LARGE ROWS", { ...RUN, maxRows: 2 });
    expect(await batchesOf(unread!)).toEqual([
      { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES },
      { rows: [[900_000]], done: false },
      { rows: [[2]], done: true },
    ]);
    expect(await unread!.close()).toEqual({ rowCount: 2, boundApplied: true });
    await until(() => server.connections[0].closed);
  });

  test("a cancel ends a run whose large row waits, and a close does", async () => {
    const { client, server } = await connected();
    const controller = new AbortController();
    const [cancelled, closed] = await Promise.all(
      [controller.signal, undefined].map((signal) => client.read("ONE LARGE ROW", { ...RUN, signal })),
    );
    expect((await cancelled.unread!.read()).nextRowBytes).toBe(PAGE_MAX_BYTES);
    controller.abort();
    await cancelled.unread!.over;
    expect((await rejection(cancelled.unread!.read())).category).toBe("cancelled");
    expect(await closed.unread!.close()).toEqual({});
    await until(() => server.connections.every((connection) => connection.closed));
    expect(server.connections.map(({ records }) => records)).toEqual([0, 0]);
  });

  test("a failure after the rows is the answer to the read that meets it, and is told once", async () => {
    const { client } = await connected();
    const { unread } = await client.read("LARGE, THEN FAILS", RUN);
    const failed = await rejection(
      (async () => {
        for (;;) await unread!.read();
      })(),
    );
    expect(failed).toMatchObject({ category: "query", message: "/ by zero" });
    expect(await unread!.close()).toEqual({});
    await unread!.over;
  });

  test("a cancel ends a run whose rows wait, and one that waits for its rows", async () => {
    const { client, server } = await connected();
    const controller = new AbortController();
    const { unread } = await client.read("LARGE PAST THE BOUND", { ...RUN, signal: controller.signal });
    await still(() => server.connections[0].records);
    controller.abort();
    await unread!.over;
    expect((await rejection(unread!.read())).category).toBe("cancelled");
    await unread!.close();

    const again = new AbortController();
    const waiting = client.read("SLOW", { ...RUN, signal: again.signal });
    await until(() => server.connections.some(({ statements }) => statements.includes("SLOW")));
    again.abort();
    expect((await rejection(waiting)).category).toBe("cancelled");
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
  });

  test("a cancel before the server answered at all leaves the connection fit for the next run", async () => {
    const { client, server } = await connected();
    for (let i = 0; i < 5; i++) {
      const controller = new AbortController();
      const running = client.read("MANY PAST THE BOUND", { ...RUN, maxRows: 100_000, signal: controller.signal });
      await Promise.resolve();
      controller.abort();
      expect((await rejection(running)).category).toBe("cancelled");
      expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    }
    expect(server.connections.length).toBeLessThanOrEqual(2);
  });

  test("a cancel between the statement and the server's first answer leaves it fit too", async () => {
    let onStatement: (statement: string) => void = () => undefined;
    const { client, server } = await connected((statement) => onStatement(statement));
    for (let i = 0; i < 5; i++) {
      const controller = new AbortController();
      onStatement = (statement) => {
        if (statement !== "SMALL") controller.abort();
      };
      const running = client.read("MANY PAST THE BOUND", { ...RUN, maxRows: 100_000, signal: controller.signal });
      expect((await rejection(running)).category).toBe("cancelled");
      expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
    }
    expect(server.connections).toHaveLength(1);
  });

  test("the client's timer ends a run whose rows wait", async () => {
    const { client } = await connected();
    const { unread } = await client.read("LARGE, THEN SLOW", { ...RUN, timeoutMs: 20 });
    await unread!.over;
    expect(await rejection(unread!.read())).toMatchObject({ category: "timeout" });
  });

  test("a connection the server cuts while the rows wait is the read's failure", async () => {
    const { client, server } = await connected();
    const { unread } = await client.read("LARGE PAST THE BOUND", RUN);
    await still(() => server.connections[0].records);
    server.connections[0].destroy();
    const failed = await rejection(
      (async () => {
        for (;;) await unread!.read();
      })(),
    );
    expect(failed.category).toBe("connection");
    expect((await client.read("SMALL", RUN)).rows).toHaveLength(3);
  });

  test("while eight results wait, a ninth statement runs", async () => {
    const { client, server } = await connected();
    const waiting = await Promise.all(Array.from({ length: 8 }, () => client.read("LARGE PAST THE BOUND", RUN)));
    expect((await client.run("SMALL", RUN)).rows).toHaveLength(3);
    expect(server.connections).toHaveLength(9);
    for (const { unread } of waiting) await unread!.close();
  });
});

describe("the records asked for at a time", () => {
  /** Reads a run to its end, or to its first `rowsWanted` rows, and answers what the server was asked for. */
  async function pulled(statement: string, maxRows: number, rowsWanted = Infinity) {
    const { client, server } = await connected();
    const { rows: first, unread } = await client.read(statement, { ...RUN, maxRows });
    let read = unread === undefined ? first.length : 0;
    for (let done = unread === undefined; !done && read < rowsWanted;) {
      const batch = await unread!.read();
      read += batch.rows.length;
      ({ done } = batch);
    }
    await unread?.close();
    return { client, server, read, pulls: server.connections[0].pulls };
  }

  test("after the first 50 small ones, all the run still wants", async () => {
    const { pulls, read } = await pulled("MANY PAST THE BOUND", 500);
    expect(read).toBe(500);
    expect(pulls).toEqual([50, 451]);
  });

  test("large ones by 50, and no more than the bound leaves", async () => {
    const { pulls, read } = await pulled("LARGE AFTER A SMALL ONE", 170);
    expect(read).toBe(170);
    expect(pulls).toEqual([50, 50, 50, 21]);
  });

  test("ones that grow in the middle, fewer again", async () => {
    const { pulls } = await pulled("GROWING", 1_000, 500);
    // 8 MiB of the 30 KB the first 50 took, and of the average with 279 of 300 KB in it, which is below 50 of them.
    expect(pulls.slice(0, 3)).toEqual([50, 279, 50]);
  });

  test("a run with a bound below 50 asks once, for one more than it", async () => {
    const { pulls, read } = await pulled("MANY PAST THE BOUND", 10);
    expect(read).toBe(10);
    expect(pulls).toEqual([11]);
  });

  test("a run after one that was stopped, over its connection, starts from its own records", async () => {
    const { client, server, pulls } = await pulled("MANY PAST THE BOUND", 50_000, 1);
    const before = pulls.length;
    expect((await client.read("MANY PAST THE BOUND", { ...RUN, maxRows: 60 })).rows).toHaveLength(60);
    expect(await client.run("MANY PAST THE BOUND", { ...RUN, maxRows: 2_500 })).toMatchObject({ truncated: true });
    expect(server.connections).toHaveLength(1);
    // The second reads whole, by the driver's own number.
    expect(pulls.slice(before)).toEqual([50, 11, 1000, 1000, 1000]);
  });
});

describe("a result needed whole", () => {
  test("is read to its end, and its large connection not kept", async () => {
    const { client, server } = await connected();
    const result = await client.run("LARGE, THEN SLOW", { ...RUN, maxRows: 9 });
    expect(result.rows).toHaveLength(9);
    expect(result.truncated).toBe(true);
    expect((await client.run("LARGE", { ...RUN, maxRows: 250 })).rows).toHaveLength(250);
    await until(() => server.connections.some(({ closed }) => closed));
  });

  test("a large row of it is read at once", async () => {
    const { client } = await connected();
    const { rows: read } = await client.run("TWO LARGE ROWS", RUN);
    expect(read.map(({ c0 }) => String(c0).length)).toEqual([900_000, 2, 900_000]);
  });

  test("one past 32 MiB is stopped with a sentence", async () => {
    const { client, server } = await connected();
    const failed = await rejection(client.run("LARGE PAST THE BOUND", { ...RUN, maxRows: 2_000 }));
    expect(failed).toMatchObject({
      category: "too-large",
      message:
        "The result is larger than 32 MiB and is needed whole, so it was not read: ask for fewer rows or for less of each value",
    });
    await until(() => server.connections[0].closed);
    expect(server.connections[0].records).toBeLessThan(700);
  });
});

describe("the console's run", () => {
  const PAGE = { maxRows: 1_000, maxBytes: 1_000_000, measure: encodedRowBytes };

  async function session() {
    const server = await boltServer(
      (statement) => CONSOLE[statement]?.() ?? { keys: [], rows: [] /* the gate's EXPLAIN */ },
    );
    opened.push(() => server.close());
    const record = served(implOver({ createClient: createBoltClient }));
    const opening: Opening = {
      connection: { host: "127.0.0.1", port: Number(new URL(server.uri).port), user: "neo4j", database: "neo4j" },
      policy: EDITOR,
    };
    const { handle } = await record.open(openContext(opening));
    const execute = async (statement: string, runId?: string) => {
      const answer = await record.console.execute(
        handle,
        { statement, page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) },
        callContext(),
      );
      return answer.results[0];
    };
    return { record, handle, server, execute };
  }

  test("answers with the first rows, and the source says the count at its close", async () => {
    const { execute } = await session();
    const source = await execute("MATCH (n) RETURN n.i AS i, n.v AS v");
    expect(source.columns.map(({ name }) => name)).toEqual(["i", "v"]);
    expect(source.rowCount).toBeUndefined();
    let read = 0;
    for (let done = false; !done;) {
      const batch = await source.next(PAGE);
      read += batch.rows.length;
      ({ done } = batch);
    }
    expect(read).toBe(400);
    expect(await source.close()).toEqual({ rowCount: 400 });
  });

  test("a row that takes far more as JSON than on the wire is held to what a page can carry", async () => {
    const { execute } = await session();
    const page = { maxRows: 500, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES };
    for (const [bound, bytes] of [
      [8, 900_002],
      [9, 1_040_001],
    ]) {
      const source = await execute(`MATCH (n) WHERE n.i > ${bound} RETURN n.i AS i, n.v AS v`);
      const { rows: read } = await pumpPage(source, page, callContext());
      expect(read).toHaveLength(1);
      const [row] = read;
      const kept = Math.floor((PAGE_MAX_BYTES - 4_000) / (bytes + 1));
      expect(row.findIndex((value) => value === `<value too large: ${bytes} bytes>`)).toBe(kept);
      expect(new Set(row.slice(kept)).size).toBe(1);
      expect(encodedRowBytes(row)).toBeLessThanOrEqual(PAGE_MAX_BYTES);
    }
  });

  test("a value replaced after the answer is told at the close", async () => {
    const { execute } = await session();
    const source = await execute("MATCH (n) WHERE n.i > 7 RETURN n.i AS i, n.v AS v");
    for (let done = false; !done;) ({ done } = await source.next(PAGE));
    expect(await source.close()).toEqual({
      rowCount: 11,
      warnings: [{ message: "A value in column v was larger than 1 MiB as JSON and was replaced by its size." }],
    });
  });

  test("a failure after the answer is the server's, as the record throws it", async () => {
    const { execute } = await session();
    const source = await execute("MATCH (n) WHERE n.i > 6 RETURN n.i AS i, n.v AS v");
    const failed = await (async () => {
      for (;;) await source.next(PAGE);
    })().catch((error: unknown) => error);
    expect(refusalOf(failed)).toMatchObject({ kind: "query", message: "/ by zero" });
    await source.close();
  });

  test("a cancel reaches a run until its last row was read, and not after", async () => {
    const { record, handle, execute } = await session();
    const source = await execute("MATCH (n) WHERE n.i > 5 RETURN n.i AS i, n.v AS v", "run-1");
    await source.next(PAGE);
    expect(await record.console.cancel!(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    const failed = await (async () => {
      for (;;) await source.next(PAGE);
    })().catch((error: unknown) => error);
    expect(refusalOf(failed).kind).toBe("cancelled");
    await source.close();
    expect(await record.console.cancel!(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });
  });

  test("the session's close ends a run whose rows wait, sent with a run id or without", async () => {
    const { record, handle, server, execute } = await session();
    const statement = "MATCH (n) WHERE n.i > 5 RETURN n.i AS i, n.v AS v";
    const sources = [await execute(statement, "run-1"), await execute(statement)];
    await record.close(handle, callContext());
    for (const source of sources) {
      const failed = await (async () => {
        for (;;) await source.next(PAGE);
      })().catch((error: unknown) => error);
      expect(refusalOf(failed).kind).toBe("cancelled");
      await source.close();
    }
    await until(() => server.connections.every(({ closed }) => closed));
  });
});
