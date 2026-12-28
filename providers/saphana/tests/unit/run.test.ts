/**
 * One statement from its text to the end of its results, against a server that answers what each test says: the pages
 * and the fetches, what is closed behind it, and what a cancel, a failure and a lost connection leave.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  fetchSizeOf,
  type HanaServer,
  type HanaServerOptions,
  type Reply,
  startHanaServer,
} from "../helpers/hana-server";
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
    const { server, on } = await connect(numbers(5_000));
    const rows = await on.rows("SELECT N FROM T", { page: { unlimited: true } });
    expect(rows).toEqual(rowsFrom(0, 5_000));
    const sizes = server.requests.filter(({ type }) => type === TYPES.fetch).map(fetchSizeOf);
    expect(sizes).toEqual([320, 3_200, 32_000]);
  });

  test("of a page are one more than it at the most, and the cursor behind them is closed", async () => {
    const { server, on } = await connect(numbers(5_000));
    const { results } = await on.execute("SELECT N FROM T", { page: { limit: 100, offset: 0 } });
    expect(await rowsOf(results[0])).toHaveLength(101);
    expect(server.requests.filter(({ type }) => type === TYPES.fetch).map(fetchSizeOf)).toEqual([69]);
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
        ? resultSet([{ name: "V", type: 99 }], [[Buffer.of(1)]], { last: false })
        : resultSet(NUMBER, [[1]]);
    });
    const { message } = await refusalOf(on.execute("SELECT V", { scope: "a" }));
    expect(message).toStartWith("Column V has a type this provider does not read");
    expect(sentTo(server)).toEqual([TYPES.execute, TYPES.closeCursor]);
    expect(await on.rows("SELECT 1 FROM DUMMY", { scope: "a" })).toEqual([[1]]);
    expect(server.connections.made).toBe(2);
  });

  test("in the bytes of a row closes the connection, and the scope is told that its settings are gone", async () => {
    const { server, on } = await connect(({ type, text }) => {
      if (type === TYPES.fetch) return [{ kind: 5, count: 3, body: ints(1) }];
      return resultSet(NUMBER, [[1]], { last: text !== "SELECT BROKEN" });
    });
    const { results } = await on.execute("SELECT BROKEN", { scope: "a" });
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("connection");
    const { warnings } = await on.execute("SELECT 1 FROM DUMMY", { scope: "a" });
    expect(warnings[0]?.message).toStartWith("The connection to the server was lost");
    expect(server.connections.made).toBe(3);
  });

  test("with the connection while a statement runs is told, and the statement is not sent again", async () => {
    const { server, on } = await connect(() => "close");
    const refused = await refusalOf(on.execute("DELETE FROM T"));
    expect(refused.kind).toBe("connection");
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
  test("of a running statement closes its connection, answers it as cancelled, and tells the scope's next one", async () => {
    const reached = Promise.withResolvers<void>();
    const { server, on } = await connect(({ text }) => {
      if (text !== "SLOW") return resultSet(NUMBER, [[1]]);
      reached.resolve();
      return "hold";
    });
    const running = refusalOf(on.execute("SLOW", { runId: "r", scope: "a" }));
    await reached.promise;
    expect(await on.cancel("r")).toBe(true);
    expect((await running).kind).toBe("cancelled");
    expect(server.connections.open).toBeLessThanOrEqual(2);
    expect(await on.cancel("r")).toBe(false);
    const { warnings } = await on.execute("SELECT 1 FROM DUMMY", { scope: "a" });
    expect(warnings[0]?.message).toStartWith("The connection was closed by the cancel");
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
