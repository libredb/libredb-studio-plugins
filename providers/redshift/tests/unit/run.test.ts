/** One statement from its text to the end of its result, against the test's own server. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { rowCountOf, Run } from "../../src/run";
import { PASSWORD } from "../helpers/endpoint";
import { type FakeOptions, fakeRedshift, type FakeServer, type Reply, until } from "../helpers/fake-redshift";
import { columns, failure, notice, ready, row } from "../helpers/messages";
import { opened, type Opened, type Opening, refusalOf, rowsOf } from "../helpers/served";

const servers: FakeServer[] = [];
const connections: Opened[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function start(options: FakeOptions = {}, opening: Opening = {}): Promise<[FakeServer, Opened]> {
  const server = await fakeRedshift(options);
  servers.push(server);
  const connection = await opened(server.port, opening);
  connections.push(connection);
  return [server, connection];
}

const READ_ONLY: Opening = { policy: { refuseWrites: true } };
const page = (limit: number) => ({ page: { limit, offset: 0 } });
const numbers = (count: number): Reply => ({
  columns: [["n", 23]],
  rows: Array.from({ length: count }, (_, index) => [String(index)]),
  tag: "SELECT",
});
/** Rows as they are asked for, `size` bytes each. */
function* endless(count: number, size: number): Generator<string[]> {
  for (let index = 0; index < count; index += 1) yield ["x".repeat(size)];
}

describe("a statement", () => {
  test("goes alone on a writing connection, and between BEGIN READ ONLY and COMMIT on a read-only one", async () => {
    const [writing, one] = await start();
    await one.rows("SELECT 1");
    expect(writing.statements()).toEqual(["SELECT 1"]);
    const [reading, other] = await start({}, READ_ONLY);
    await other.rows("SELECT 1");
    await other.rows("SHOW DATABASES");
    expect(reading.statements()).toEqual(["BEGIN READ ONLY", "SELECT 1", "COMMIT", "SHOW DATABASES"]);
  });

  test("asks for the rows of the page alone, and answers the same ones where the server ignores that", async () => {
    for (const ignoresLimit of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const [server, connection] = await start({ answer: () => numbers(5_000), ignoresLimit });
      // oxlint-disable-next-line no-await-in-loop -- the same.
      const rows = await connection.rows("SELECT n FROM t", page(10));
      expect(rows).toHaveLength(10);
      expect(server.sent.at(-1)?.limit).toBe(10);
      // oxlint-disable-next-line no-await-in-loop -- the same.
      expect(await connection.rows("SELECT n FROM t", page(10_000))).toHaveLength(5_000);
    }
  });

  test("has no row limit where it is no query, or where it makes a table", async () => {
    const [server, connection] = await start();
    const statements = ["INSERT INTO t VALUES (1)", "SELECT * INTO u FROM t", "EXPLAIN SELECT 1", "CALL p()"];
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    for (const statement of statements) await connection.execute(statement, page(10));
    expect(server.sent.map(({ limit }) => limit)).toEqual([0, 0, 0, 0]);
  });

  test("says whether it kept to the page, which Studio shows as a result that goes on", async () => {
    const [, connection] = await start({ answer: () => numbers(20) });
    const applied = async (statement: string, asked: Partial<ExecuteRequest>) =>
      (await connection.execute(statement, asked)).pageApplied;
    expect(await applied("SELECT n FROM t", page(10))).toBe(true);
    expect(await applied("SHOW DATABASES", page(10))).toBe(true);
    expect(await applied("CALL p()", page(10))).toBe(false);
    expect(await applied("SELECT n FROM t", { page: { unlimited: true } })).toBe(false);
  });

  test("states how many rows it changed, and the server's notices as warnings", async () => {
    const [, connection] = await start({
      answer: (sql) => (sql.startsWith("DELETE") ? { tag: "DELETE 3", before: [notice("a"), notice("b")] } : undefined),
    });
    const { results, warnings } = await connection.execute("DELETE FROM t");
    expect(results[0]?.rowCount).toBe(3);
    expect(results[0]?.columns).toEqual([]);
    expect(warnings.map(({ message }) => message)).toEqual(["a", "b"]);
  });

  test("passes on no notice that holds the password", async () => {
    const [, connection] = await start({
      answer: () => ({ tag: "VACUUM", before: [notice(`it was ${PASSWORD}`), notice("a word")] }),
    });
    const { warnings } = await connection.execute("VACUUM t");
    expect(warnings).toHaveLength(2);
    expect(JSON.stringify(warnings)).not.toContain(PASSWORD);
  });

  test("that asks for a plan is guarded as any other on a read-only connection", async () => {
    const [server, connection] = await start({}, READ_ONLY);
    await connection.execute("EXPLAIN SELECT 1");
    expect(server.statements()).toEqual(["BEGIN READ ONLY", "EXPLAIN SELECT 1", "COMMIT"]);
  });

  test("keeps a hundred notices and says how many were left out", async () => {
    const [, connection] = await start({
      answer: () => ({ tag: "VACUUM", before: Array.from({ length: 130 }, (_, index) => notice(`n${index}`)) }),
    });
    const { warnings } = await connection.execute("VACUUM t");
    expect(warnings).toHaveLength(101);
    expect(warnings.at(-1)?.message).toBe("30 more notices of the server were left out.");
  });

  test("that is empty answers no columns and no rows", async () => {
    const [, connection] = await start();
    const { results } = await connection.execute("");
    expect([results[0]?.columns, await rowsOf(results[0])]).toEqual([[], []]);
  });

  test("names two columns of one name apart", async () => {
    const [, connection] = await start({ answer: () => ({ columns: [["a"], ["a"]], rows: [["1", "2"]] }) });
    const { results } = await connection.execute("SELECT 1 a, 2 a");
    expect(new Set(results[0]?.columns.map(({ name }) => name)).size).toBe(2);
  });

  test("that is longer than 16 MB or holds a NUL is not sent", async () => {
    const [server, connection] = await start();
    for (const statement of [`SELECT '${"x".repeat(16 * 1024 * 1024)}'`, "SELECT 1\0"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another.
      const refusal = await refusalOf(connection.execute(statement));
      expect(refusal).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    }
    expect(server.statements()).toEqual([]);
  });
});

describe("a refusal of the server", () => {
  test("carries its words, its code and its place, and leaves the connection as it is", async () => {
    const [server, connection] = await start({
      answer: (sql) => (sql === "SELECT x" ? { error: failure("42703", "no x", { P: "8" }) } : undefined),
    });
    expect(await refusalOf(connection.execute("SELECT x", { scope: "a" }))).toMatchObject({
      kind: "query",
      message: "no x",
      sqlState: "42703",
      position: 8,
    });
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(new Set(server.sent.map(({ pid }) => pid)).size).toBe(1);
  });

  test("is the first of two, and anything but the end behind it ends the connection", async () => {
    const first = failure("42P01", "the reason");
    const [, two] = await start({ answer: () => ({ raw: [first, failure("57014", "the second"), ready("I")] }) });
    expect((await refusalOf(two.execute("SELECT 1"))).message).toBe("the reason");
    const [server, more] = await start({ answer: () => ({ raw: [columns([["a"]]), first, row(["1"])] }) });
    expect((await refusalOf(more.execute("SELECT 1", { scope: "a" }))).message).toBe("the reason");
    await until(() => server.connections.open === 1);
  });

  test("shows no hash of the password that the server repeats", async () => {
    // MD5 of the password and the user name of the tests.
    const hash = "079b4a2125297f64fdfef8952d5ae302";
    const [, connection] = await start({
      auth: "md5",
      answer: () => ({ error: failure("42601", `near ${hash}`) }),
    });
    const { message } = await refusalOf(connection.execute("SELECT 1"));
    expect(message).toContain("withheld");
    expect(message).not.toContain(hash);
  });

  test("on a read-only connection ends its transaction before the next statement", async () => {
    const [server, connection] = await start(
      { answer: (sql) => (sql === "SELECT x" ? { error: failure("25006", "transaction is read-only") } : undefined) },
      READ_ONLY,
    );
    await refusalOf(connection.execute("SELECT x", { scope: "a" }));
    await connection.rows("SELECT 1", { scope: "a" });
    expect(server.statements()).toEqual([
      "BEGIN READ ONLY",
      "SELECT x",
      "ROLLBACK",
      "BEGIN READ ONLY",
      "SELECT 1",
      "COMMIT",
    ]);
  });

  test("on a read-only connection whose ROLLBACK gets no answer ends the connection", async () => {
    const [server, connection] = await start(
      {
        answer: (sql) =>
          sql === "SELECT x" ? { error: failure("42703", "no x") } : sql === "ROLLBACK" ? { hangs: true } : undefined,
      },
      READ_ONLY,
    );
    const original = AbortSignal.timeout.bind(AbortSignal);
    const times = spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 5_000 ? 20 : ms));
    await refusalOf(connection.execute("SELECT x", { scope: "a" }));
    const next = await refusalOf(connection.execute("SELECT 1", { scope: "a" })).finally(() => times.mockRestore());
    expect(next.message).toStartWith("The session of this run has ended");
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    const ran = (sql: string) => server.sent.find((sent) => sent.sql === sql)?.pid;
    expect(ran("SELECT 1")).not.toBe(ran("SELECT x"));
  });

  test("in the user's own transaction leaves that to the user", async () => {
    const [server, connection] = await start({
      answer: (sql) => (sql === "SELECT x" ? { error: failure("42703", "no x") } : undefined),
    });
    await connection.execute("BEGIN", { scope: "a" });
    await refusalOf(connection.execute("SELECT x", { scope: "a" }));
    expect((await refusalOf(connection.execute("SELECT 1", { scope: "a" }))).message).toContain("aborted");
    await connection.execute("ROLLBACK", { scope: "a" });
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).toEqual(["BEGIN", "SELECT x", "ROLLBACK", "SELECT 1"]);
  });

  test("behind rows that were read ends the reading, and none of them is lost before it", async () => {
    const [, connection] = await start({ answer: () => ({ ...numbers(3), error: failure("XX000", "late") }) });
    const answer = await connection.execute("SELECT n FROM t").catch((error: unknown) => error as Error);
    const read = answer instanceof Error ? answer : await refusalOf(rowsOf(answer.results[0]));
    expect(read.message).toBe("late");
  });
});

describe("a statement that is stopped", () => {
  const hanging: FakeOptions = { answer: (sql) => (sql.includes("hang") ? { ...numbers(3), hangs: true } : undefined) };

  test("ends on the server at the first request, and its connection goes on", async () => {
    const [server, connection] = await start(hanging);
    const running = refusalOf(connection.execute("DELETE hang", { runId: "r", scope: "a" }));
    await until(() => server.statements().length === 1);
    expect(await connection.cancel("r")).toBe(true);
    expect(await running).toMatchObject({ kind: "cancelled", message: "The statement was cancelled." });
    expect(server.requests).toHaveLength(1);
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).toEqual(["DELETE hang", "SELECT 1"]);
    expect(server.connections.made).toBe(3);
  });

  test("by the time of the call ends as one, with the kind timeout", async () => {
    const [server, connection] = await start(hanging);
    const refusal = await refusalOf(connection.execute("DELETE hang", {}, { deadlineMs: 200 }));
    expect(refusal.kind).toBe("timeout");
    await until(() => server.requests.length === 1);
  });

  test("is stopped by CANCEL on another connection where the request does nothing", async () => {
    const [server, connection] = await start({ ...hanging, ignores: ["request"] });
    const running = refusalOf(connection.execute("DELETE hang", { runId: "r", scope: "a" }));
    await until(() => server.statements().length === 1);
    expect(await connection.cancel("r")).toBe(true);
    expect((await running).kind).toBe("cancelled");
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(server.statements()).toEqual(["DELETE hang", "CANCEL 1002", "SELECT 1"]);
    expect(server.sent.map(({ pid }) => pid)).toEqual([1_002, 1_001, 1_002]);
  });

  test("loses its connection where nothing stops it, and says that the server did not confirm", async () => {
    const [server, connection] = await start({ ...hanging, ignores: ["request", "CANCEL"] });
    const running = refusalOf(connection.execute("DELETE hang", { runId: "r" }));
    await until(() => server.statements().length === 1);
    expect(await connection.cancel("r")).toBe(false);
    expect(await running).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled. The server did not confirm that the statement stopped.",
    });
    await until(() => server.statements().includes("SELECT pg_terminate_backend(1002)"));
  }, 15_000);

  test("while it waits for its turn is not sent, and the one before it goes on", async () => {
    const release = Promise.withResolvers<void>();
    const [server, connection] = await start({
      answer: (sql) => (sql === "SELECT slow" ? { ...numbers(1), until: release.promise } : undefined),
    });
    const before = connection.rows("SELECT slow", { scope: "a" });
    await until(() => server.statements().length === 1);
    const waiting = refusalOf(connection.execute("DELETE FROM t", { scope: "a", runId: "w" }));
    expect(await connection.cancel("w")).toBe(true);
    expect(await waiting).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent.",
    });
    release.resolve();
    expect(await before).toEqual([[0]]);
    expect(server.statements()).toEqual(["SELECT slow"]);
    expect(server.requests).toEqual([]);
  });

  test("in the moment its turn comes is not sent", async () => {
    const stop = new AbortController();
    const sent: unknown[] = [];
    const session = { status: "I", send: (statements: unknown) => Promise.resolve(void sent.push(statements)) };
    let released = 0;
    const lease = { held: { session, unchanged: true }, release: () => void (released += 1) };
    const sessions = {
      forStatement: () => {
        stop.abort(new Error("stopped"));
        return Promise.resolve(lease);
      },
    };
    const run = new Run(sessions as never, "a", { signal: stop.signal } as never, false, () => {});
    const facts = { reads: false, paged: false, shows: false };
    const refusal = await refusalOf(run.execute("DELETE FROM t", facts as never, { unlimited: true }));
    expect(refusal.message).toContain("before it was sent");
    expect([sent, released]).toEqual([[], 1]);
  });

  test("never meets the next statement: that one waits until the request was taken", async () => {
    const [server, connection] = await start({ ...hanging, cancelTakesMs: 150, ignores: [] });
    const release = Promise.withResolvers<void>();
    const [other, second] = await start({
      cancelTakesMs: 200,
      answer: (sql) => (sql === "DELETE slow" ? { tag: "DELETE 1", until: release.promise } : undefined),
    });
    const running = second.execute("DELETE slow", { runId: "r", scope: "a" });
    await until(() => other.statements().length === 1);
    const cancelled = second.cancel("r");
    await until(() => other.requests.length === 1);
    // It ends by itself while the request is still on its way.
    release.resolve();
    expect((await running).results[0]?.rowCount).toBe(1);
    const next = second.rows("SELECT 1", { scope: "a" });
    await Bun.sleep(50);
    expect(other.statements()).toEqual(["DELETE slow"]);
    expect(await cancelled).toBe(false);
    expect(await next).toEqual([[1]]);
    expect(await connection.rows("SELECT 1")).toEqual([[1]]);
    expect(server.requests).toEqual([]);
  });

  type Order = readonly ("cancel" | "abort")[];
  const orders: readonly Order[] = [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]];
  /** Runs `statement` and stops it in `order`, and answers what the server was asked. */
  async function stop(connection: Opened, server: FakeServer, order: Order, statement: string, scope?: string) {
    const caller = new AbortController();
    const running = connection
      .execute(statement, { runId: "r", ...(scope === undefined ? {} : { scope }) }, { signal: caller.signal })
      .then(({ results }) => rowsOf(results[0]))
      .catch(() => {});
    await until(() => server.statements().includes(statement));
    const cancels = order.map((way) => (way === "abort" ? caller.abort() : connection.cancel("r")));
    await until(() => server.requests.length > 0);
    return { running, cancels: Promise.all(cancels) };
  }

  test.each(orders.map((order) => [order.join(", then "), order] as const))(
    "asks the server once: %s",
    async (_, order) => {
      const [server, connection] = await start({
        answer: (sql) => (sql === "DELETE hang" ? { hangs: true } : undefined),
      });
      const { running, cancels } = await stop(connection, server, order, "DELETE hang", "a");
      await running;
      await cancels;
      await connection.rows("SELECT 1", { scope: "a" });
      expect(server.requests).toHaveLength(1);
      expect(server.statements()).toEqual(["DELETE hang", "SELECT 1"]);
      expect(new Set(server.sent.map(({ pid }) => pid)).size).toBe(1);
    },
  );

  describe.each([
    ["the request", { cancelTakesMs: 400 }],
    ["CANCEL", { ignores: ["request"] }],
  ] as const)("whose stop the server takes late, by %s", (way, options) => {
    /** A server where `statement` ends by itself while its stop is still on the way, and the next ones hang a while. */
    async function late(statement: string): Promise<[FakeServer, Opened, () => void]> {
      const ends = Promise.withResolvers<void>();
      const [server, connection] = await start({
        ...options,
        answer: (sql) => {
          if (sql === statement) return { ...numbers(1), until: ends.promise };
          if (sql === "SELECT next") return { ...numbers(1), until: Bun.sleep(600) };
          return sql.startsWith("CANCEL") ? { tag: "CANCEL", until: Bun.sleep(400) } : undefined;
        },
      });
      return [server, connection, ends.resolve];
    }
    const isAsked = (server: FakeServer): boolean =>
      way === "CANCEL" ? server.statements().some((sql) => sql.startsWith("CANCEL")) : server.requests.length > 0;
    const original = AbortSignal.timeout.bind(AbortSignal);
    const faster = () =>
      spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 5_000 ? 100 : ms === 2_000 ? 20 : ms));

    test.each(orders.map((order) => [order.join(", then "), order] as const))(
      "gives its session to no other statement: %s",
      async (_, order) => {
        const clock = faster();
        try {
          for (const [statement, scope] of [
            ["DELETE slow", "a"],
            ["SELECT slow", undefined],
          ] as const) {
            // oxlint-disable-next-line no-await-in-loop -- one case follows another.
            const [server, connection, end] = await late(statement);
            // oxlint-disable-next-line no-await-in-loop -- the same.
            const { running, cancels } = await stop(connection, server, order, statement, scope);
            // oxlint-disable-next-line no-await-in-loop -- the same.
            await until(() => isAsked(server));
            end();
            // oxlint-disable-next-line no-await-in-loop -- the same.
            await Promise.all([running, cancels]);
            if (scope !== undefined) {
              // oxlint-disable-next-line no-await-in-loop -- the same.
              const refusal = await refusalOf(connection.execute("SELECT next", { scope }));
              expect(refusal.message).toStartWith("The session of this run has ended");
            }
            // oxlint-disable-next-line no-await-in-loop -- the same.
            expect(await connection.rows("SELECT next", scope === undefined ? {} : { scope })).toEqual([[0]]);
            const ran = (sql: string) => server.sent.find((sent) => sent.sql === sql)?.pid;
            expect(ran("SELECT next")).not.toBe(ran(statement));
            expect(server.requests.filter(({ pid }) => pid === ran(statement))).toHaveLength(1);
          }
        } finally {
          clock.mockRestore();
        }
      },
    );
  });

  test("of what a page left over, taken late by the server, meets no next statement", async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 5_000 ? 100 : ms));
    try {
      const ends = Promise.withResolvers<void>();
      const [server, connection] = await start({
        cancelTakesMs: 400,
        ignoresLimit: true,
        answer: (sql) => {
          if (sql === "SELECT much") return { ...numbers(500), until: ends.promise };
          return sql === "SELECT next" ? { ...numbers(1), until: Bun.sleep(600) } : undefined;
        },
      });
      const page = connection.rows("SELECT much", { page: { limit: 10, offset: 0 }, scope: "a" });
      await until(() => server.requests.length === 1);
      // It ends by itself while the request is still on its way.
      ends.resolve();
      expect(await page).toHaveLength(10);
      expect(await connection.rows("SELECT next", { scope: "a" })).toEqual([[0]]);
      const ran = (sql: string) => server.sent.find((sent) => sent.sql === sql)?.pid;
      expect(ran("SELECT next")).not.toBe(ran("SELECT much"));
      expect(server.requests.map(({ pid }) => pid)).toEqual([ran("SELECT much") as number]);
    } finally {
      clock.mockRestore();
    }
  });

  test("while its rows are read ends the reading with the reason", async () => {
    const [server, connection] = await start({
      answer: () => ({ columns: [["a"]], rows: endless(200_000, 4_096), tag: "SELECT" }),
    });
    const { results } = await connection.execute("SELECT a FROM t", { runId: "r", page: { unlimited: true } });
    const pull = { maxRows: 10, maxBytes: 1_048_576, measure: encodedRowBytes, readsNextRowBytes: true } as const;
    expect((await results[0]?.next(pull))?.rows.length).toBeGreaterThan(0);
    expect(await connection.cancel("r")).toBe(true);
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("cancelled");
    expect(server.requests).toHaveLength(1);
  });

  test("answers no for a name nobody runs, and the same name twice at once is refused", async () => {
    const [server, connection] = await start(hanging);
    expect(await connection.cancel("nobody")).toBe(false);
    const running = refusalOf(connection.execute("DELETE hang", { runId: "r" }));
    await until(() => server.statements().length === 1);
    expect((await refusalOf(connection.execute("SELECT 1", { runId: "r" }))).kind).toBe("refused-before-send");
    await connection.cancel("r");
    await running;
  });
});

describe("a result that is not read to its end", () => {
  test("is stopped on the server where its rest is large, and the connection goes on", async () => {
    const [server, connection] = await start({
      ignoresLimit: true,
      answer: (sql) =>
        sql === "SELECT a FROM t" ? { columns: [["a"]], rows: endless(20_000, 4_096), tag: "SELECT" } : undefined,
    });
    expect(await connection.rows("SELECT a FROM t", { ...page(10), scope: "a" })).toHaveLength(10);
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(server.requests).toHaveLength(1);
  });

  test("tells of the open transaction that failed with it", async () => {
    const [, connection] = await start({
      ignoresLimit: true,
      answer: (sql) =>
        sql === "SELECT a FROM t" ? { columns: [["a"]], rows: endless(20_000, 4_096), tag: "SELECT" } : undefined,
    });
    await connection.execute("BEGIN", { scope: "a" });
    const { results } = await connection.execute("SELECT a FROM t", { ...page(10), scope: "a" });
    const [source] = results;
    await source?.next({ maxRows: 5, maxBytes: 1_048_576, measure: encodedRowBytes, readsNextRowBytes: true });
    const end = await source?.close();
    expect(end?.warnings?.map(({ message }) => message).join()).toContain("send ROLLBACK to go on");
  });

  test("of a statement that writes runs to its end", async () => {
    const [server, connection] = await start({
      answer: () => ({ columns: [["a"]], rows: endless(8_000, 4_096), tag: "CALL" }),
    });
    const { results } = await connection.execute("CALL p()", page(1));
    await results[0]?.close();
    expect(server.requests).toEqual([]);
  });
});

describe("a connection that ends", () => {
  test("under a statement says that it may have run", async () => {
    const [server, connection] = await start({ answer: () => ({ hangs: true }) });
    const running = refusalOf(connection.execute("DELETE FROM t"));
    await until(() => server.statements().length === 1);
    server.drop();
    expect(await running).toMatchObject({
      kind: "connection",
      message: "The server closed the connection before it answered. The statement may have run.",
    });
  });

  test("with a word of the server passes that on", async () => {
    const [, connection] = await start({
      answer: () => ({ raw: [failure("57P01", "terminating connection due to a restart")], closes: true }),
    });
    expect((await refusalOf(connection.execute("SELECT 1"))).message).toBe("terminating connection due to a restart");
  });
});

test("the count of changed rows is the last word of the server's, where it is one", () => {
  expect(rowCountOf("INSERT 0 3")).toBe(3);
  expect(rowCountOf("COPY 12")).toBe(12);
  expect(rowCountOf("SELECT 5")).toBeUndefined();
  expect(rowCountOf("CREATE TABLE")).toBeUndefined();
  expect(rowCountOf("5")).toBeUndefined();
  expect(rowCountOf(`INSERT 0 ${"9".repeat(16)}`)).toBeUndefined();
  expect(rowCountOf(undefined)).toBeUndefined();
});
