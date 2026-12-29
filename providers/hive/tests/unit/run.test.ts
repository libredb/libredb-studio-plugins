/** One statement from its text to its end on the server: the fetches, the close, a cancel and the sessions it leaves. */
import { afterEach, describe, expect, test } from "bun:test";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { nextFetchRows } from "../../src/run";
import { IDLE_SESSION_MS, MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS } from "../../src/sessions";
import { failed, type FakeHive, type FakeOptions, type FakeStatement, startFakeHive } from "../helpers/fake-hive";
import type { ReceivedCall } from "../helpers/hive-server";
import { opened, type Opened, refusalOf, rowsOf } from "../helpers/served";

const running: { server: FakeHive; hive: Opened }[] = [];

afterEach(async () => {
  for (const { server, hive } of running.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- the connection closes before its server stops.
    await hive.close();
    // oxlint-disable-next-line no-await-in-loop -- the connection closes before its server stops.
    await server.stop();
  }
});

async function connected(options: FakeOptions = {}) {
  const server = await startFakeHive(options);
  const hive = await opened(server.port, {
    engine: options.product === "Impala" ? "impala" : "hive",
    ...(options.mode === "http" ? { connection: { thriftTransport: "http" } } : {}),
  });
  running.push({ server, hive });
  // What the open sent is not the statements'.
  server.calls.length = 0;
  return { server, hive };
}

const numbers = (count: number): FakeStatement => ({
  columns: [{ name: "n", type: 3 }],
  rows: Array.from({ length: count }, (_, at) => [at]),
});
const RUNNING: FakeStatement = { ...numbers(1), state: 1 };
const LIMIT = { maxRows: 5, maxBytes: 1_048_576, measure: encodedRowBytes };

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!holds()) await Bun.sleep(1);
}

const count = (server: FakeHive, name: string): number => server.names().filter((each) => each === name).length;
const fetched = (server: FakeHive) =>
  server.calls.filter(({ name }) => name === "FetchResults").map(({ request }) => Number(request["3"]));
const sessionOf = (call: ReceivedCall | undefined): unknown =>
  (call?.request["1"] as Record<string, Record<string, unknown>> | undefined)?.["1"]?.["1"];

describe("the fetches", () => {
  test("grow from 10 rows, and an answer without a row ends the result whatever the server says before", async () => {
    const { server, hive } = await connected({ statement: () => numbers(12_345) });
    const rows = await rowsOf((await hive.execute("SELECT n", { page: { unlimited: true } })).results[0]);
    expect(rows.map(([n]) => n)).toEqual(Array.from({ length: 12_345 }, (_, at) => at));
    expect(fetched(server)).toEqual([10, 100, 1_000, 10_000, 10_000, 10_000]);
    expect(server.sent().at(-1)).toBe("CloseOperation");
  });

  test("ask for the rows of the page and no more, and the result ends with the last of them", async () => {
    const { server, hive } = await connected({ statement: () => numbers(12_345) });
    const { results, pageApplied } = await hive.execute("SELECT n", { page: { limit: 50, offset: 0 } });
    // Studio takes the last of these rows for the one that says the result goes on only where the page is applied.
    expect(pageApplied).toBe(true);
    expect(await rowsOf(results[0])).toHaveLength(50);
    expect(fetched(server)).toEqual([10, 40]);
    // The rows that are left go with the operation, and the statement is not cancelled.
    expect(server.sent().slice(-2)).not.toContain("CancelOperation");
    expect(count(server, "CloseOperation")).toBe(1);
  });

  test("are sized by the rows before them", () => {
    expect(nextFetchRows(10, 10, 100)).toBe(100);
    expect(nextFetchRows(10_000, 10_000, 100_000)).toBe(10_000);
    expect(nextFetchRows(100, 100, 100 * 64 * 1024)).toBe(16);
    expect(nextFetchRows(10, 1, 20 * 1_048_576)).toBe(1);
  });

  test("a fetch that found no row yet is sent again", async () => {
    const waiting = [
      [1, { struct: [[1, { i32: 2 }]] }],
      [2, { bool: true }],
    ] as const;
    const empty = [
      [1, { struct: [[1, { i32: 0 }]] }],
      [2, { bool: true }],
    ] as const;
    const { server, hive } = await connected({
      product: "Impala",
      statement: () => ({ ...numbers(1), fetch: (index) => [waiting, empty][index] }),
    });
    expect(await hive.rows("SELECT n")).toEqual([[0]]);
    expect(fetched(server)).toEqual([10, 10, 10, 100]);
  });

  test("two columns of one name keep both their values", async () => {
    const { hive } = await connected({
      statement: () => ({
        columns: [
          { name: "id", type: 3 },
          { name: "id", type: 3 },
        ],
        rows: [[1, 2]],
      }),
    });
    const [source] = (await hive.execute("SELECT id, id")).results;
    expect(new Set(source?.columns.map(({ name }) => name)).size).toBe(2);
    expect(await rowsOf(source)).toEqual([[1, 2]]);
  });

  test("a failure while the rows are read is the server's, and closes the statement", async () => {
    const { server, hive } = await connected({
      statement: () => ({
        ...numbers(100),
        fetch: (index) =>
          index === 1
            ? [
                [
                  1,
                  {
                    struct: [
                      [1, { i32: 3 }],
                      [5, { string: "a split was lost" }],
                    ],
                  },
                ],
              ]
            : undefined,
      }),
    });
    const [source] = (await hive.execute("SELECT n")).results;
    expect(await refusalOf(rowsOf(source))).toMatchObject({ kind: "query", message: "a split was lost" });
    expect(count(server, "CloseOperation")).toBe(1);
  });
});

describe("a statement that ends otherwise", () => {
  test.each([
    [3, "cancelled", "The statement was cancelled on the server."],
    [4, "query", "The server closed the statement before it finished."],
    [8, "timeout", "The server stopped the statement at its time limit."],
    [5, "query", "The server refused the statement and gave no reason."],
    [42, "connection", "The server's answer is not HiveServer2's protocol."],
  ] as const)("state %d is %s", async (state, kind, message) => {
    const { hive } = await connected({ statement: () => ({ state }) });
    expect(await refusalOf(hive.execute("SELECT 1"))).toMatchObject({ kind, message });
  });

  test("the server is told the time the call has left", async () => {
    const { server, hive } = await connected({ statement: () => numbers(1) });
    await rowsOf((await hive.execute("SELECT 1", {}, { deadlineMs: 30_000 })).results[0]);
    const sent = server.calls.find(({ name }) => name === "ExecuteStatement")?.request;
    expect(Number(sent?.["5"])).toBe(35);
  });
});

describe("a stopped statement", () => {
  test.each(["Apache Hive", "Impala"] as const)(
    "of %s answers at once, and is cancelled and its session closed",
    async (product) => {
      const { server, hive } = await connected({ product, statement: () => RUNNING });
      const controller = new AbortController();
      const waiting = refusalOf(hive.execute("SELECT 1", {}, { signal: controller.signal }));
      await until(() => count(server, "GetOperationStatus") > 1);
      controller.abort();
      expect(await waiting).toMatchObject({ kind: "cancelled" });
      await until(() => count(server, "CloseSession") === 1);
      expect(server.sent().slice(-3)).toEqual(["CancelOperation", "CloseOperation", "CloseSession"]);
    },
  );

  test("whose fetch holds the socket is cancelled over a second one", async () => {
    const { server, hive } = await connected({
      product: "Impala",
      statement: () => ({ ...numbers(100), fetch: (index) => (index === 1 ? "hold" : undefined) }),
    });
    const [source] = (await hive.execute("SELECT n", { runId: "one" })).results;
    await source?.next(LIMIT);
    await source?.next(LIMIT);
    const reading = refusalOf(source?.next(LIMIT));
    await until(() => fetched(server).length === 2);
    expect(await hive.cancel("one")).toBe(true);
    expect(await reading).toMatchObject({ kind: "cancelled" });
    await until(() => count(server, "CloseSession") === 1);
    const [first, second] = ["ExecuteStatement", "CancelOperation"].map((name) =>
      server.calls.find((call) => call.name === name),
    );
    expect(second?.connection).toBeGreaterThan(first?.connection ?? 0);
    expect(await hive.cancel("one")).toBe(false);
  });

  test("in the middle of its result says so at the next read", async () => {
    const { hive } = await connected({ statement: () => numbers(100) });
    const [source] = (await hive.execute("SELECT n", { runId: "one" })).results;
    await source?.next(LIMIT);
    await source?.next(LIMIT);
    expect(await hive.cancel("one")).toBe(true);
    expect(await refusalOf(source?.next(LIMIT))).toMatchObject({ kind: "cancelled" });
  });

  test("whose call's time is over says so", async () => {
    const { hive } = await connected({ statement: () => RUNNING });
    const signal = AbortSignal.timeout(50);
    expect(await refusalOf(hive.execute("SELECT 1", {}, { signal }))).toMatchObject({ kind: "timeout" });
  });

  test("that was not answered a handle yet has its session closed", async () => {
    const { server, hive } = await connected({ product: "Impala", statement: () => ({ instead: "hold" }) });
    const waiting = refusalOf(hive.execute("SELECT 1", { runId: "one" }));
    await until(() => count(server, "ExecuteStatement") === 1);
    await hive.cancel("one");
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    await until(() => count(server, "CloseSession") === 1);
    expect(sessionOf(server.calls.at(-1))).toBe(
      sessionOf(server.calls.find(({ name }) => name === "ExecuteStatement")),
    );
  });

  test("that was sent and waits for its turn to ask for its state is cancelled, and its session closed", async () => {
    const holding = Promise.withResolvers<void>();
    let holds = false;
    const { server, hive } = await connected({
      statement: (text) => (text === "SELECT 1" ? RUNNING : numbers(1)),
      before: ({ name }) => (holds && name === "ExecuteStatement" ? holding.promise : undefined),
    });
    const first = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "first" }));
    await until(() => count(server, "GetOperationStatus") === 1);
    holds = true;
    const second = hive.execute("SELECT 2", { scope: "one" }).catch(() => {});
    await until(() => count(server, "ExecuteStatement") === 2);
    // Longer than the first statement waits between two looks, so that its next one stands behind the second.
    await Bun.sleep(300);
    expect(await hive.cancel("first")).toBe(true);
    expect(await first).toMatchObject({ kind: "cancelled" });
    holding.resolve();
    await until(() => count(server, "CloseSession") === 1);
    expect(server.names()).toContain("CancelOperation");
    await second;
  });

  test("a name that runs already is refused, and is free again after its statement", async () => {
    const { server, hive } = await connected({ statement: () => numbers(1) });
    const [source] = (await hive.execute("SELECT 1", { runId: "one" })).results;
    expect(await refusalOf(hive.execute("SELECT 2", { runId: "one" }))).toMatchObject({ kind: "refused-before-send" });
    await rowsOf(source);
    await rowsOf((await hive.execute("SELECT 3", { runId: "one" })).results[0]);
    expect(server.statements).toEqual(["SELECT 1", "SELECT 3"]);
  });
});

/** The sessions the statements ran in, in their order. */
const sessions = (server: FakeHive): unknown[] =>
  server.calls.filter(({ name }) => name === "ExecuteStatement").map(sessionOf);

describe("the sessions", () => {
  test("a scope keeps its own, and what it set reaches no other", async () => {
    const { server, hive } = await connected();
    await hive.execute("SET a=1", { scope: "one" });
    await hive.execute("SELECT 1", { scope: "one" });
    await hive.execute("SELECT 1", { scope: "two" });
    const [first, again, other] = sessions(server);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    await hive.endScope("one");
    await hive.execute("SELECT 1", { scope: "three" });
    expect(sessions(server)[3]).not.toBe(first);
    await until(() => count(server, "CloseSession") === 1);
    expect(sessionOf(server.calls.findLast(({ name }) => name === "CloseSession"))).toBe(first);
  });

  test("one that only read is used again, by one statement at a time", async () => {
    const { server, hive } = await connected({ statement: () => numbers(1) });
    await hive.rows("SELECT 1");
    await hive.rows("SELECT 2");
    await hive.rows("USE shop");
    await hive.rows("SELECT 3");
    const [first, second, third, fourth] = sessions(server);
    expect([second, third]).toEqual([first, first]);
    expect(fourth).not.toBe(first);
    expect(IDLE_SESSION_MS).toBe(60_000);
  });

  test("the end of a scope stops what still runs in it", async () => {
    const { server, hive } = await connected({ statement: () => RUNNING });
    const waiting = refusalOf(hive.execute("SELECT 1", { scope: "one" }));
    await until(() => count(server, "GetOperationStatus") > 0);
    await hive.endScope("one");
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    await until(() => count(server, "CloseSession") === 1);
    expect(count(server, "CancelOperation")).toBe(1);
  });

  test("a statement that is stopped while another of its scope is at work ends at once and leaves the session", async () => {
    const started = Promise.withResolvers<void>();
    const { server, hive } = await connected({
      statement: () => numbers(1),
      before: ({ name }) => (name === "ExecuteStatement" ? started.promise : undefined),
    });
    const first = hive.execute("SELECT 1", { scope: "one" });
    await until(() => count(server, "ExecuteStatement") === 1);
    const second = refusalOf(hive.execute("SELECT 2", { scope: "one", runId: "second" }));
    await Bun.sleep(10);
    expect(await hive.cancel("second")).toBe(true);
    expect(await second).toMatchObject({ kind: "cancelled" });
    started.resolve();
    expect(await rowsOf((await first).results[0])).toEqual([[0]]);
    expect(await rowsOf((await hive.execute("SELECT 3", { scope: "one" })).results[0])).toEqual([[0]]);
    expect(server.statements).toEqual(["SELECT 1", "SELECT 3"]);
    expect(count(server, "CloseSession")).toBe(0);
  });

  test("over HTTP, one that is stopped while it waits for a socket is not sent and leaves the session", async () => {
    const started = Promise.withResolvers<void>();
    const { server, hive } = await connected({
      mode: "http",
      statement: () => numbers(1),
      before: ({ name }) => (name === "ExecuteStatement" && server.statements.length > 0 ? started.promise : undefined),
    });
    const run = (text: string, runId?: string) =>
      hive.execute(text, { scope: "one", ...(runId === undefined ? {} : { runId }) });
    await run("USE shop");
    const atWork = [run("SELECT 1"), run("SELECT 2")];
    await until(() => count(server, "ExecuteStatement") === 3);
    // They hold both sockets of the session.
    const third = refusalOf(run("SELECT 3", "third"));
    await Bun.sleep(10);
    expect(await hive.cancel("third")).toBe(true);
    expect(await third).toMatchObject({ kind: "cancelled" });
    started.resolve();
    for (const { results } of await Promise.all(atWork)) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      expect(await rowsOf(results[0])).toEqual([[0]]);
    }
    expect(await rowsOf((await run("SELECT 4")).results[0])).toEqual([[0]]);
    expect(server.statements.toSorted()).toEqual(["SELECT 1", "SELECT 2", "SELECT 4", "USE shop"]);
    expect(new Set(sessions(server)).size).toBe(1);
    expect(count(server, "CloseSession")).toBe(0);
  });

  test("over HTTP, one that is stopped once it was sent has its session closed", async () => {
    const { server, hive } = await connected({
      mode: "http",
      before: ({ name }) => (name === "ExecuteStatement" ? new Promise(() => {}) : undefined),
    });
    const waiting = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "run" }));
    await until(() => count(server, "ExecuteStatement") === 1);
    expect(await hive.cancel("run")).toBe(true);
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    await until(() => count(server, "CloseSession") === 1);
  });

  test("a statement that is stopped while the session of its scope opens ends at once and is not sent", async () => {
    const opening = Promise.withResolvers<void>();
    let waits = false;
    const { server, hive } = await connected({
      statement: () => numbers(1),
      before: ({ name }) => (waits && name === "OpenSession" ? opening.promise : undefined),
    });
    waits = true;
    const first = hive.execute("SELECT 1", { scope: "one" });
    await until(() => count(server, "OpenSession") === 1);
    const second = refusalOf(hive.execute("SELECT 2", { scope: "one", runId: "second" }));
    expect(await hive.cancel("second")).toBe(true);
    expect(await second).toMatchObject({ kind: "cancelled" });
    opening.resolve();
    expect(await rowsOf((await first).results[0])).toEqual([[0]]);
    expect(server.statements).toEqual(["SELECT 1"]);
  });

  test("where the statement that opens the session of its scope is stopped, the others that wait open one of their own", async () => {
    const opening = Promise.withResolvers<void>();
    let waits = false;
    const { server, hive } = await connected({
      statement: () => numbers(1),
      before: ({ name }) => (waits && name === "OpenSession" ? opening.promise : undefined),
    });
    waits = true;
    const first = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "first" }));
    await until(() => count(server, "OpenSession") === 1);
    const others = ["SELECT 2", "SELECT 3"].map((text) => hive.execute(text, { scope: "one" }));
    // Neither is lost with the first one, nor one of them with another that is stopped too.
    const stopped = refusalOf(hive.execute("SELECT 4", { scope: "one", runId: "fourth" }));
    expect(await hive.cancel("fourth")).toBe(true);
    expect(await stopped).toMatchObject({ kind: "cancelled" });
    waits = false;
    expect(await hive.cancel("first")).toBe(true);
    expect(await first).toMatchObject({ kind: "cancelled" });
    for (const { results } of await Promise.all(others)) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      expect(await rowsOf(results[0])).toEqual([[0]]);
    }
    expect(server.statements.toSorted()).toEqual(["SELECT 2", "SELECT 3"]);
    expect(new Set(sessions(server)).size).toBe(1);
    expect(count(server, "OpenSession")).toBe(2);
    opening.resolve();
    // The session nobody waits for any more is ended on the server.
    await until(() => count(server, "CloseSession") === 1);
  });

  test("a session the server refuses is asked for once, however many statements of its scope wait for it", async () => {
    let refuses = false;
    const { server, hive } = await connected({
      instead: ({ name }) => (refuses && name === "OpenSession" ? failed("Failed to open new session") : undefined),
    });
    refuses = true;
    const answers = ["SELECT 1", "SELECT 2", "SELECT 3"].map((text) => refusalOf(hive.execute(text, { scope: "one" })));
    for (const { message } of await Promise.all(answers)) expect(message).toContain("Failed to open new session");
    expect(count(server, "OpenSession")).toBe(1);
  });

  test("the statements of a scope that find its session stopped open one between them", async () => {
    const { server, hive } = await connected({ statement: (text) => (text === "SELECT 1" ? RUNNING : numbers(1)) });
    running.length = 0;
    const first = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "first" }));
    await until(() => count(server, "ExecuteStatement") === 1);
    expect(await hive.cancel("first")).toBe(true);
    expect(await first).toMatchObject({ kind: "cancelled" });
    const others = ["SELECT 2", "SELECT 3"].map((text) => hive.execute(text, { scope: "one" }));
    for (const { results } of await Promise.all(others)) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      expect(await rowsOf(results[0])).toEqual([[0]]);
    }
    expect(count(server, "OpenSession")).toBe(2);
    await hive.close();
    // The catalog's session was opened before them.
    expect(count(server, "CloseSession")).toBe(count(server, "OpenSession") + 1);
    await server.stop();
  });

  test("the place of a session that several statements find stopped is given back once", async () => {
    const { server, hive } = await connected({ statement: (text) => (text === "SELECT 1" ? RUNNING : numbers(1)) });
    await hive.execute("SET a=1", { scope: "one" });
    const first = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "first" }));
    await until(() => count(server, "ExecuteStatement") === 2);
    await hive.cancel("first");
    await first;
    const others = ["SELECT 2", "SELECT 3"].map((text) => refusalOf(hive.execute(text, { scope: "one" })));
    for (const { message } of await Promise.all(others)) expect(message).toStartWith("The server ended this session");
    await until(() => count(server, "CloseSession") === 1);
    const sources = await Promise.all(Array.from({ length: MAX_STATEMENT_SESSIONS }, () => hive.execute("SELECT 4")));
    const fifth = hive.execute("SELECT 5");
    await Bun.sleep(30);
    expect(server.statements).not.toContain("SELECT 5");
    await sources[0]?.results[0]?.close();
    await (await fifth).results[0]?.close();
  });

  test("a scope whose session was stopped after a SET says that what it set is gone", async () => {
    const { server, hive } = await connected({ statement: (text) => (text === "SELECT 1" ? RUNNING : {}) });
    await hive.execute("SET a=1", { scope: "one" });
    const waiting = refusalOf(hive.execute("SELECT 1", { scope: "one", runId: "run" }));
    await until(() => count(server, "ExecuteStatement") === 2);
    await hive.cancel("run");
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    expect(await refusalOf(hive.execute("SELECT 2", { scope: "one" }))).toMatchObject({
      kind: "connection",
      message:
        "The server ended this session, after a rest or a restart. Run the statement again; USE and SET of the old session are gone.",
    });
    await hive.execute("SELECT 3", { scope: "one" });
    expect(server.statements).toEqual(["SET a=1", "SELECT 1", "SELECT 3"]);
  });

  test("a statement on a session the server ended is not sent twice", async () => {
    let gone = false;
    const { server, hive } = await connected({
      statement: () =>
        gone
          ? {
              instead: [
                [
                  1,
                  {
                    struct: [
                      [1, { i32: 3 }],
                      [5, { string: "Invalid SessionHandle: SessionHandle [0]" }],
                    ],
                  },
                ],
              ],
            }
          : numbers(1),
    });
    await hive.rows("SELECT 1");
    gone = true;
    expect((await refusalOf(hive.execute("SELECT 2"))).message).toStartWith("The server ended this session");
    gone = false;
    expect(await hive.rows("SELECT 3")).toEqual([[0]]);
    expect(server.statements).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    expect(sessions(server)[2]).not.toBe(sessions(server)[1]);
  });

  test("a statement past the most sessions waits for one to be given back", async () => {
    const { server, hive } = await connected({ statement: () => numbers(1) });
    const sources = await Promise.all(Array.from({ length: MAX_STATEMENT_SESSIONS }, () => hive.execute("SELECT 1")));
    const fifth = hive.execute("SELECT 5");
    await Bun.sleep(30);
    expect(server.statements).toHaveLength(MAX_STATEMENT_SESSIONS);
    await sources[0]?.results[0]?.close();
    await (await fifth).results[0]?.close();
    expect(server.statements).toHaveLength(MAX_STATEMENT_SESSIONS + 1);
    await Promise.all(sources.slice(1).map(({ results }) => results[0]?.close()));
  });

  test(
    "a statement that waits too long for a session is told so",
    async () => {
      const { server, hive } = await connected({ statement: () => numbers(1) });
      await Promise.all(Array.from({ length: MAX_STATEMENT_SESSIONS }, () => hive.execute("SELECT 1")));
      expect(await refusalOf(hive.execute("SELECT 5"))).toMatchObject({ kind: "pool-exhausted" });
      expect(server.statements).toHaveLength(MAX_STATEMENT_SESSIONS);
    },
    SESSION_WAIT_MS + 5_000,
  );

  test("the end of the connection closes every session by name, and waits for the ends", async () => {
    const { server, hive } = await connected({ statement: (text) => (text === "SELECT 1" ? numbers(100) : {}) });
    running.length = 0;
    await hive.execute("SELECT 1", { scope: "one" });
    await hive.execute("SET a=1", { scope: "two" });
    const waiting = refusalOf(hive.execute("SELECT 1", { scope: "three" }));
    await hive.close();
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    // The catalog's, the two scopes' and, where it was opened by then, the third's.
    const opened = 1 + count(server, "OpenSession");
    expect(count(server, "CloseSession")).toBe(opened);
    // The first statement's rows were still to be read.
    expect(count(server, "CancelOperation")).toBeGreaterThan(0);
    await until(() => server.connections.open === 0);
    await server.stop();
  });
});
