/**
 * One statement from its text to the end of its results, against a server that answers what each test says: the pages
 * and the fetches, what is closed behind it, and what a cancel, a failure and a lost connection leave.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { envReader } from "@libredb/provider-sdk/calls";
import { Run } from "../../src/run";
import type { Lease } from "../../src/sessions";
import {
  fetchSizeOf,
  type HanaServer,
  type HanaServerOptions,
  type Reply,
  startHanaServer,
} from "../helpers/hana-server";
import { PASSWORD } from "../helpers/endpoint";
import { type Opened, opened, refusalOf, rowsOf } from "../helpers/served";
import {
  affected,
  columnsPart,
  errorPart,
  ints,
  long,
  type ReceivedRequest,
  resultSet,
  rowsPart,
  TYPE,
} from "../helpers/wire";

const NUMBER = [{ name: "N", type: TYPE.int }];
const TYPES = {
  execute: 2,
  prepare: 3,
  executePrepared: 13,
  closeCursor: 69,
  dropStatement: 70,
  fetch: 71,
  disconnect: 77,
};

const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- a connection is closed before its server.
    await end();
  }
});

async function connect(
  answer: HanaServerOptions["answer"],
  options: Partial<HanaServerOptions> = {},
): Promise<{ server: HanaServer; on: Opened }> {
  const server = await startHanaServer({ ...options, ...(answer === undefined ? {} : { answer }) });
  ends.push(() => server.stop());
  const on = await opened(server.port);
  ends.push(() => on.close());
  server.requests.length = 0;
  return { server, on };
}

const typesOf = (server: HanaServer): number[] => server.requests.map(({ type }) => type);
/** The requests on the connections that run statements: the first is the catalog's. */
const sentTo = (server: HanaServer): number[] =>
  server.requests
    .filter(({ connection, type }) => connection > 1 && type !== 65 && type !== 66)
    .map(({ type }) => type);

const rowsFrom = (first: number, count: number): number[][] =>
  Array.from({ length: count }, (_, index) => [first + index]);

/** A cursor over the numbers up to `total`. */
function numbers(total: number): (request: ReceivedRequest) => Reply {
  let sent = 0;
  const next = (most: number): number[][] => {
    const rows = rowsFrom(sent, Math.min(most, total - sent));
    sent += rows.length;
    return rows;
  };
  return (request) => {
    if (request.type === TYPES.fetch) return [rowsPart(NUMBER, next(fetchSizeOf(request)), { last: sent === total })];
    sent = 0;
    return resultSet(NUMBER, next(32), { last: sent === total });
  };
}

describe("the rows", () => {
  test("come as they are asked for, each fetch at most ten times the one before it", async () => {
    const { server, on } = await connect(numbers(80_000));
    const rows = await on.rows("SELECT N FROM T", { page: { unlimited: true } });
    expect(rows).toEqual(rowsFrom(0, 80_000));
    const sizes = server.requests.filter(({ type }) => type === TYPES.fetch).map(fetchSizeOf);
    expect(sizes).toEqual([320, 3_200, 32_000, 32_767, 32_767]);
  });

  test("are refused where the server sends more than were asked for, or none and no end", async () => {
    const malformed = { kind: "connection", message: "The server's answer is not SAP HANA's protocol." };
    const first = await connect(() => resultSet(NUMBER, rowsFrom(0, 33)));
    expect(await refusalOf(first.on.execute("SELECT N FROM T"))).toMatchObject(malformed);
    for (const more of [321, 0]) {
      let fetches = 0;
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const { on } = await connect(({ type }) => {
        if (type !== TYPES.fetch) return resultSet(NUMBER, rowsFrom(0, 32), { last: false });
        return fetches++ < 5 ? [rowsPart(NUMBER, rowsFrom(0, more), { last: false })] : "close";
      });
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const { results } = await on.execute("SELECT N FROM T");
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      expect(await refusalOf(rowsOf(results[0]))).toMatchObject(malformed);
      expect(fetches).toBe(1);
    }
  });

  test("have 4,096 columns at the most", async () => {
    const wide = (count: number) => Array.from({ length: count }, () => ({ name: "N", type: TYPE.int }));
    const { on } = await connect(({ text }) => resultSet(wide(Number(text)), []));
    expect((await on.execute("4096")).results[0]?.columns).toHaveLength(4_096);
    expect((await refusalOf(on.execute("4097"))).kind).toBe("connection");
  });

  test("of a page are as many as were asked for at the most, and the cursor behind them is closed", async () => {
    const { server, on } = await connect(numbers(5_000));
    const { results, pageApplied } = await on.execute("SELECT N FROM T", { page: { limit: 100, offset: 0 } });
    // Studio takes the last of these rows for the one that says the result goes on only where the page is applied.
    expect(pageApplied).toBe(true);
    expect(await rowsOf(results[0])).toHaveLength(100);
    expect(server.requests.filter(({ type }) => type === TYPES.fetch).map(fetchSizeOf)).toEqual([68]);
    expect(typesOf(server)).toContain(TYPES.closeCursor);
    expect(server.statements()).toEqual(["SELECT N FROM T"]);
  });

  test("of several results are each read, and equal names of columns told apart", async () => {
    const two = [...NUMBER, ...NUMBER];
    const { on } = await connect(() => [...resultSet(two, [[1, 2]]), ...resultSet(NUMBER, [[3]], { cursor: 2 })]);
    const { results } = await on.execute("CALL P()");
    expect(results).toHaveLength(2);
    expect(new Set(results[0]?.columns.map(({ name }) => name)).size).toBe(2);
    expect([await rowsOf(results[0]), await rowsOf(results[1])]).toEqual([[[1, 2]], [[3]]]);
  });

  test("of a result behind the first come with a fetch, since the server answers its cursor alone", async () => {
    const { on } = await connect(({ type }) =>
      type === TYPES.fetch
        ? [rowsPart(NUMBER, [[2]])]
        : [...resultSet(NUMBER, [[1]]), ...resultSet(NUMBER, [], { cursor: 2 }).slice(0, 2)],
    );
    const { results } = await on.execute("CALL P()");
    expect([await rowsOf(results[0]), await rowsOf(results[1])]).toEqual([[[1]], [[2]]]);
  });

  test("that a statement changed are counted where the server counts them", async () => {
    const changing = (functionCode: number, ...rows: number[]) =>
      connect(() => ({ parts: [affected(...rows)], functionCode }));
    const count = async (made: ReturnType<typeof changing>) =>
      (await (await made).on.execute("X")).results[0]?.rowCount;
    expect(await count(changing(2, 3, 4))).toBe(7);
    expect(await count(changing(2, -2))).toBeUndefined();
    expect(await count(changing(1, 0))).toBeUndefined();
  });
});

describe("a statement with parameters", () => {
  const prepared =
    (takes: number, reply: Reply) =>
    (request: ReceivedRequest): Reply =>
      request.type === TYPES.prepare
        ? [
            { kind: 10, count: 1, body: long(5) },
            { kind: 47, count: takes, body: Buffer.alloc(16 * takes) },
            columnsPart(NUMBER),
          ]
        : reply;

  test("is prepared, run once and dropped", async () => {
    const described = resultSet(NUMBER, [[1]]).slice(1);
    const { server, on } = await connect(prepared(1, described));
    expect(await on.rows("SELECT N FROM T WHERE N = ?", { params: [1] })).toEqual([[1]]);
    expect(sentTo(server).slice(0, 3)).toEqual([TYPES.prepare, TYPES.executePrepared, TYPES.dropStatement]);
  });

  test("is not run with another number of them, and is dropped all the same", async () => {
    const { server, on } = await connect(prepared(2, "close"));
    const refused = await refusalOf(on.execute("SELECT ?, ? FROM DUMMY", { params: [1] }));
    expect(refused).toMatchObject({ message: "The statement takes 2 parameters and was given 1. Nothing was sent." });
    expect(sentTo(server).slice(0, 2)).toEqual([TYPES.prepare, TYPES.dropStatement]);
  });
});

describe("what goes wrong", () => {
  test("in a statement leaves the connection of its scope for the next one", async () => {
    const { server, on } = await connect(({ text }) =>
      text === "BAD" ? { error: { code: 257, message: "sql syntax error" } } : resultSet(NUMBER, [[1]]),
    );
    expect(await refusalOf(on.execute("BAD", { scope: "a" }))).toMatchObject({ kind: "query", engineCode: "257" });
    expect(await on.rows("SELECT 1 FROM DUMMY", { scope: "a" })).toEqual([[1]]);
    expect(server.connections.made).toBe(2);
  });

  test("in a column nobody can read closes the cursor and keeps the connection", async () => {
    const { server, on } = await connect(({ type, text }) => {
      if (type === TYPES.closeCursor) return [];
      return text === "SELECT V"
        ? resultSet([{ name: `V ${PASSWORD}`, type: 99 }], [[Buffer.of(1)]], { last: false })
        : resultSet(NUMBER, [[1]]);
    });
    const { message } = await refusalOf(on.execute("SELECT V", { scope: "a" }));
    expect(message).toStartWith("Column ");
    expect(message).toContain(" has a type this provider does not read (type 99). Cast it to NVARCHAR.");
    expect(message).not.toContain(PASSWORD);
    expect(sentTo(server)).toEqual([TYPES.execute, TYPES.closeCursor]);
    expect(await on.rows("SELECT 1 FROM DUMMY", { scope: "a" })).toEqual([[1]]);
    expect(server.connections.made).toBe(2);
  });

  test("in the bytes of a row closes the connection, and the scope's next statement is refused once for it", async () => {
    const { server, on } = await connect(({ type, text }) => {
      if (type === TYPES.fetch) return [{ kind: 5, count: 3, body: ints(1) }];
      return resultSet(NUMBER, [[1]], { last: text !== "SELECT BROKEN" });
    });
    const { results } = await on.execute("SELECT BROKEN", { scope: "a" });
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("connection");
    expect(await refusalOf(on.execute("DELETE FROM T", { scope: "a" }))).toMatchObject({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "The connection to the server was lost: SET and temporary tables of this run are gone. Run the statement again to go on without them. Nothing was sent.",
    });
    expect((await on.execute("SELECT 1 FROM DUMMY", { scope: "a" })).warnings).toEqual([]);
    expect(server.statements()).toEqual(["SELECT BROKEN", "SELECT 1 FROM DUMMY"]);
    expect(server.connections.made).toBe(3);
  });

  test("with the connection while a statement runs is told, and the statement is not sent again", async () => {
    const { server, on } = await connect(() => "close");
    const refused = await refusalOf(on.execute("DELETE FROM T"));
    expect(refused).toMatchObject({
      kind: "connection",
      message: "The connection to the server was lost while the statement ran. It may or may not have taken effect.",
    });
    expect(server.statements()).toEqual(["DELETE FROM T"]);
  });

  test("a warning beside a result is passed on", async () => {
    const { on } = await connect(() => [
      ...resultSet(NUMBER, [[1]]),
      errorPart({ code: 1347, message: "careful", level: 0 }),
    ]);
    expect((await on.execute("SELECT 1 FROM DUMMY")).warnings).toMatchObject([{ message: "careful" }]);
  });
});

describe("a cancel", () => {
  /** A server that never answers SLOW, and the moment it came. */
  function slow() {
    const reached = Promise.withResolvers<void>();
    const answer = ({ text }: ReceivedRequest): Reply => {
      if (text !== "SLOW") return resultSet(NUMBER, [[1]]);
      reached.resolve();
      return "hold";
    };
    return { reached, answer };
  }

  test("of a running statement closes its connection, and the scope's next one is refused once for it", async () => {
    const { reached, answer } = slow();
    const { server, on } = await connect(answer);
    const running = refusalOf(on.execute("SLOW", { runId: "r", scope: "a" }));
    await reached.promise;
    expect(await on.cancel("r")).toBe(true);
    expect((await running).kind).toBe("cancelled");
    expect(server.connections.open).toBeLessThanOrEqual(2);
    expect(await on.cancel("r")).toBe(false);
    const refused = await refusalOf(on.execute("DELETE FROM T", { scope: "a" }));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(refused.message).toBe(
      "The connection was closed because a statement of this run was cancelled or ran out of time: SET and temporary tables of this run are gone. Run the statement again to go on without them. Nothing was sent.",
    );
    expect(await on.rows("SELECT 1 FROM DUMMY", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).not.toContain("DELETE FROM T");
  });

  test("of a running statement lets the one that waits behind it go nowhere, and says why", async () => {
    const { reached, answer } = slow();
    const { server, on } = await connect(answer);
    const running = refusalOf(on.execute("SLOW", { runId: "r", scope: "a" }));
    await reached.promise;
    const behind = refusalOf(on.execute("WAITS", { scope: "a" }));
    await on.cancel("r");
    expect((await running).kind).toBe("cancelled");
    expect((await behind).message).toStartWith("The connection was closed because a statement");
    expect(await on.rows("NEXT", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).toEqual(["SLOW", "NEXT"]);
  });

  test("is not claimed where a statement ran out of its own time", async () => {
    const { on } = await connect(slow().answer);
    const late = await refusalOf(on.execute("SLOW", { scope: "a" }, { signal: AbortSignal.timeout(20) }));
    expect(late).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within the time of the call.",
    });
    expect((await refusalOf(on.execute("NEXT", { scope: "a" }))).message).toStartWith(
      "The connection was closed because a statement of this run was cancelled or ran out of time: SET",
    );
  });

  /** A server that answers SLOW when it is told to, and a statement of a scope that runs there. */
  async function busy() {
    const reached = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const made = await connect(async ({ text }) => {
      if (text === "SLOW") {
        reached.resolve();
        await answered.promise;
      }
      return resultSet(NUMBER, [[1]], { last: text !== "HELD" });
    });
    return { ...made, reached: reached.promise, go: () => answered.resolve() };
  }

  test("of a statement that only waits for its turn, or the end of its time, leaves the one that runs", async () => {
    const { server, on, reached, go } = await busy();
    const running = on.rows("SLOW", { scope: "a" });
    await reached;
    const waiting = refusalOf(on.execute("WAITS", { runId: "w", scope: "a" }));
    const late = refusalOf(on.execute("LATE", { scope: "a" }, { signal: AbortSignal.timeout(20) }));
    expect(await on.cancel("w")).toBe(true);
    expect([await waiting, await late]).toMatchObject([
      { kind: "cancelled", message: "The statement was cancelled before it was sent." },
      {
        kind: "timeout",
        message:
          "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
      },
    ]);
    go();
    expect(await running).toEqual([[1]]);
    expect(await on.rows("NEXT", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).toEqual(["SLOW", "NEXT"]);
    expect(server.connections.made).toBe(2);
  });

  test("of a statement whose rows are held closes its cursor alone, once another one that runs is through", async () => {
    const { server, on, reached, go } = await busy();
    await on.execute("HELD", { runId: "h", scope: "a" });
    const running = on.rows("SLOW", { scope: "a" });
    await reached;
    const cancelled = on.cancel("h");
    await Bun.sleep(5);
    expect(typesOf(server)).not.toContain(TYPES.closeCursor);
    go();
    expect([await cancelled, await running]).toEqual([true, [[1]]]);
    expect(typesOf(server)).toContain(TYPES.closeCursor);
    expect(server.connections.made).toBe(2);
  });

  test("waits 2 seconds at the most for a cursor to close, and only a server that does not answer loses its connection", async () => {
    const { server, on, reached, go } = await busy();
    const held = await on.execute("HELD", { scope: "a" });
    const running = on.rows("SLOW", { scope: "a" });
    await reached;
    const silent = await connect(() => resultSet(NUMBER, [[1]], { last: false }), {
      intercept: ({ type }) => (type === TYPES.closeCursor ? "hold" : undefined),
    });
    const unanswered = await silent.on.execute("HELD", { scope: "a" });
    const started = performance.now();
    await Promise.all([held.results[0]?.close(), unanswered.results[0]?.close()]);
    expect(performance.now() - started).toBeLessThan(3_000);
    go();
    expect(await running).toEqual([[1]]);
    expect(await on.rows("NEXT", { scope: "a" })).toEqual([[1]]);
    expect(typesOf(server)).toContain(TYPES.closeCursor);
    expect(server.connections.made).toBe(2);
    expect((await refusalOf(silent.on.execute("NEXT", { scope: "a" }))).kind).toBe("refused-before-send");
  });

  test("goes on where the server refuses to close a cursor", async () => {
    const { server, on } = await connect(() => resultSet(NUMBER, [[1]], { last: false }), {
      intercept: ({ type }) =>
        type === TYPES.closeCursor ? { error: { code: 1000, message: "no such cursor" } } : undefined,
    });
    const { results } = await on.execute("HELD", { scope: "a" });
    await results[0]?.close();
    await on.execute("NEXT", { scope: "a" });
    expect(server.connections.made).toBe(2);
  });

  test("finds its statement by a name that only one has at a time", async () => {
    const { reached, answer } = slow();
    const { server, on } = await connect(answer);
    const running = refusalOf(on.execute("SLOW", { runId: "r" }));
    await reached.promise;
    expect(await refusalOf(on.execute("SECOND", { runId: "r" }))).toMatchObject({
      kind: "refused-before-send",
      message: "A statement of this name is already running on this connection. Nothing was sent.",
    });
    await on.cancel("r");
    expect((await running).kind).toBe("cancelled");
    expect(server.statements()).toEqual(["SLOW"]);
    expect(await on.rows("THIRD", { runId: "r" })).toEqual([[1]]);
  });

  test("of a statement whose rows are read ends them", async () => {
    const { server, on } = await connect(numbers(5_000));
    const { results } = await on.execute("SELECT N FROM T", { runId: "r" });
    expect(await on.cancel("r")).toBe(true);
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("cancelled");
    await results[0]?.close();
    expect(typesOf(server)).not.toContain(TYPES.fetch);
  });
});

test("a statement that is stopped as its connection comes is not sent, says so and gives the connection back", async () => {
  for (const [reason, kind, message] of [
    [undefined, "cancelled", "The statement was cancelled before it was sent."],
    [
      new DOMException("over", "TimeoutError"),
      "timeout",
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    ],
  ] as const) {
    const stop = new AbortController();
    let [asked, released] = [0, 0];
    const lease = {
      session: { ask: async () => (asked += 1) },
      commits: true,
      ready() {},
      release: () => (released += 1),
    } as unknown as Lease;
    const context = { deadline: Date.now() + 1_000, signal: stop.signal, env: envReader([], () => undefined) };
    const page = { limit: 10, offset: 0 };
    const answer = new Run(undefined, context, () => {}).execute({ statement: "SELECT 1", page }, async () => {
      stop.abort(reason);
      return lease;
    });
    // oxlint-disable-next-line no-await-in-loop -- one stop after the other.
    expect(await refusalOf(answer)).toMatchObject({ kind, message });
    expect([asked, released]).toEqual([0, 1]);
  }
});
