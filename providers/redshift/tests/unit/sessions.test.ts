/** The connections of one handle: who gets which, what a scope keeps, and what becomes of one that is lost. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Session } from "../../src/session";
import { type FakeOptions, fakeRedshift, type FakeServer, until } from "../helpers/fake-redshift";
import { complete, failure, NO_COLUMNS, ready, wants } from "../helpers/messages";
import { open, opened, type Opened, type Opening, refusalOf } from "../helpers/served";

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

/** The connection each of the user's statements ran on, by its number behind the first. */
const places = (server: FakeServer): number[] => server.sent.map(({ pid }) => pid - 1_001);
const LOST = "The session of this run has ended: ";

/** Closes a connection the test ends itself. */
async function closed(connection: Opened): Promise<void> {
  connections.splice(connections.indexOf(connection), 1);
  await connection.close();
}

function* many(count: number, cell: string): Generator<string[]> {
  for (let index = 0; index < count; index += 1) yield [cell];
}

describe("a scope", () => {
  test("keeps its connection from one statement to the next, and shares it with no other", async () => {
    const [server, connection] = await start();
    await connection.execute("SET a TO 1", { scope: "a" });
    await connection.execute("SET a TO 2", { scope: "b" });
    await connection.rows("SELECT 1", { scope: "a" });
    expect(places(server)).toEqual([1, 2, 1]);
  });

  test("runs its statements in the order they came", async () => {
    const [server, connection] = await start();
    const statements = Array.from({ length: 20 }, (_, index) => `DELETE FROM t${index}`);
    await Promise.all(statements.map((statement) => connection.execute(statement, { scope: "a" })));
    expect(server.statements()).toEqual(statements);
  });

  test("that ends in an open transaction rolls it back, and its changed connection serves nobody else", async () => {
    const [server, connection] = await start();
    await connection.execute("BEGIN", { scope: "a" });
    expect(await connection.endScope("a")).toBe("rolled-back");
    expect(await connection.endScope("a")).toBe("none");
    await connection.rows("SELECT 1", { scope: "b" });
    expect(server.statements()).toEqual(["BEGIN", "ROLLBACK", "SELECT 1"]);
    expect(places(server)).toEqual([1, 1, 2]);
  });

  test("whose ROLLBACK gets no answer loses its connection", async () => {
    const [server, connection] = await start({
      answer: (sql) => (sql === "ROLLBACK" ? { hangs: true } : undefined),
    });
    await connection.execute("BEGIN", { scope: "a" });
    const original = AbortSignal.timeout.bind(AbortSignal);
    const times = spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 5_000 ? 20 : ms));
    await connection.endScope("a").finally(() => times.mockRestore());
    await until(() => server.connections.open === 1);
  });

  test("that only read hands its connection to the next one", async () => {
    const [server, connection] = await start();
    await connection.rows("SELECT 1", { scope: "a" });
    expect(await connection.endScope("a")).toBe("none");
    await connection.rows("SELECT 1", { scope: "b" });
    expect(places(server)).toEqual([1, 1]);
  });

  test("that read much does not hand its connection on, nor keep it", async () => {
    const [server, connection] = await start({
      answer: (sql) =>
        sql === "SELECT much" ? { columns: [["a"]], rows: many(5_000, "x".repeat(4_096)), tag: "SELECT" } : undefined,
    });
    await connection.rows("SELECT much", { page: { unlimited: true } });
    await connection.rows("SELECT 1");
    await connection.rows("SELECT much", { scope: "a", page: { unlimited: true } });
    await connection.rows("SELECT 1", { scope: "a" });
    expect(places(server)).toEqual([1, 2, 2, 3]);
  });

  test("whose statement called a function of the user's does not hand it on", async () => {
    const [server, connection] = await start();
    await connection.rows("SELECT my_function()", { scope: "a" });
    await connection.endScope("a");
    await connection.rows("SELECT 1", { scope: "b" });
    expect(places(server)).toEqual([1, 2]);
  });

  test("that ends stops the statement it still runs", async () => {
    const [server, connection] = await start({
      answer: (sql) => (sql === "DELETE hang" ? { hangs: true } : undefined),
    });
    const running = refusalOf(connection.execute("DELETE hang", { scope: "a" }));
    await until(() => server.statements().length === 1);
    expect(await connection.endScope("a")).toBe("none");
    expect((await running).kind).toBe("cancelled");
  });
});

describe("a connection that was lost at rest", () => {
  const sessions: Session[] = [];
  const original = Session.open.bind(Session);
  let opening: { mockRestore(): void };
  beforeEach(() => {
    opening = spyOn(Session, "open").mockImplementation(async (...given) => {
      const session = await original(...given);
      sessions.push(session);
      return session;
    });
  });
  afterEach(() => {
    opening.mockRestore();
    sessions.length = 0;
  });

  /** Ends every connection from the server's side, and waits until the package knows: the server knows it first. */
  async function dropped(server: FakeServer): Promise<void> {
    server.drop();
    await until(() => sessions.length > 0 && sessions.every(({ usable }) => !usable));
  }

  test("refuses the next statement of its scope once, sends nothing, and the one after it runs", async () => {
    const [server, connection] = await start();
    await connection.execute("SET a TO 1", { scope: "a" });
    await dropped(server);
    const refusal = await refusalOf(connection.execute("DELETE FROM t", { scope: "a" }));
    expect(refusal).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(refusal.message).toStartWith(LOST);
    await connection.execute("DELETE FROM t", { scope: "a" });
    expect(server.statements()).toEqual(["SET a TO 1", "DELETE FROM t"]);
  });

  test("is one that the server sent something on that nobody asked for", async () => {
    const [server, connection] = await start({
      answer: (sql) =>
        sql === "SET a TO 1"
          ? { raw: [NO_COLUMNS, complete("SET"), ready("I"), failure("57P01", "the cluster restarts")] }
          : undefined,
    });
    await connection.execute("SET a TO 1", { scope: "a" });
    await until(() => server.connections.open === 1);
    expect((await refusalOf(connection.execute("SELECT 1", { scope: "a" }))).message).toStartWith(LOST);
  });

  test("is replaced with no word where the scope only read", async () => {
    const [server, connection] = await start();
    await connection.rows("SELECT 1", { scope: "a" });
    await dropped(server);
    expect(await connection.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
  });

  test("is replaced for the tree and for health, and the read is sent again", async () => {
    const [server, connection] = await start();
    server.drop();
    await until(() => server.connections.open === 0);
    expect((await connection.health()).roundTripMs).toBeGreaterThanOrEqual(0);
    server.drop();
    expect((await connection.health()).roundTripMs).toBeGreaterThanOrEqual(0);
  });
});

test("four statements run at once, and a fifth waits ten seconds for one of them", async () => {
  const original = setTimeout;
  const [server, connection] = await start({
    answer: (sql) => (sql.startsWith("DELETE") ? { hangs: true } : undefined),
  });
  const running = [1, 2, 3, 4].map((n) => refusalOf(connection.execute(`DELETE ${n}`, { runId: `r${n}` })));
  await until(() => server.statements().length === 4);
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) =>
    original(work, ms !== undefined && ms > 9_000 && ms <= 10_000 ? 20 : ms)) as typeof setTimeout);
  const fifth = await refusalOf(connection.execute("DELETE 5")).finally(() => clock.mockRestore());
  expect(fifth.kind).toBe("pool-exhausted");
  const sixth = connection.rows("SELECT 1");
  await connection.cancel("r1");
  expect(await sixth).toEqual([[1]]);
  await Promise.all(["r2", "r3", "r4"].map((run) => connection.cancel(run)));
  await Promise.all(running);
  expect(server.statements()).not.toContain("DELETE 5");
});

test("a sign-in the server refused is not made again for the next statement", async () => {
  let isRefusing = false;
  const [server, connection] = await start({
    get auth() {
      return isRefusing ? [failure("28000", "password authentication failed")] : "nothing";
    },
  });
  isRefusing = true;
  for (const _ of [1, 2, 3]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement after another, as a user sends them.
    expect((await refusalOf(connection.execute("SELECT 1"))).kind).toBe("authentication");
  }
  expect(server.startups).toHaveLength(2);
});

test("health is one round trip that asks no query", async () => {
  const [server, connection] = await start();
  const health = await connection.health();
  expect(health).toMatchObject({ databaseSize: "N/A", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] });
  expect(server.statements()).toEqual([]);
});

test("a server that does not answer health in ten seconds loses the connection, and the next call opens one", async () => {
  let isSilent = false;
  const [server, connection] = await start({
    get ignoresSync() {
      return isSilent;
    },
  });
  isSilent = true;
  const original = AbortSignal.timeout.bind(AbortSignal);
  const times = spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 10_000 ? 20 : ms));
  const refusal = await refusalOf(connection.health()).finally(() => times.mockRestore());
  expect(refusal).toMatchObject({ kind: "connection", message: "The server did not answer within 10 seconds." });
  await until(() => server.connections.open === 0);
  isSilent = false;
  expect((await connection.health()).roundTripMs).toBeGreaterThanOrEqual(0);
});

test("a read whose caller went is stopped on the server, and the next one has a connection of its own", async () => {
  const [server, connection] = await start({
    answer: (sql) => (sql === "SHOW DATABASES" ? { hangs: true } : undefined),
  });
  const stop = new AbortController();
  const reading = refusalOf(connection.tree({ action: "containers" }, { signal: stop.signal }));
  await until(() => server.statements().length === 1);
  stop.abort();
  expect((await reading).kind).toBe("cancelled");
  expect((await connection.health()).roundTripMs).toBeGreaterThanOrEqual(0);
  await until(() => server.requests.length === 1 && server.connections.open === 1);
});

describe("close", () => {
  test("says goodbye on every connection, stops what runs, and leaves none open", async () => {
    const [server, connection] = await start({
      answer: (sql) => (sql === "DELETE hang" ? { hangs: true } : undefined),
    });
    const running = refusalOf(connection.execute("DELETE hang"));
    await connection.execute("BEGIN", { scope: "a" });
    await until(() => server.statements().length === 2);
    await closed(connection);
    expect((await running).kind).toBe("cancelled");
    await until(() => server.connections.open === 0);
  });

  test("ends a connection that is open only when nobody wants it any more", async () => {
    const [server, connection] = await start();
    const stop = new AbortController();
    const original = Session.open.bind(Session);
    const opening = spyOn(Session, "open").mockImplementation(async (...given) => {
      const session = await original(...given);
      stop.abort();
      return session;
    });
    const refusal = refusalOf(connection.execute("SELECT 1", {}, { signal: stop.signal }));
    expect((await refusal.finally(() => opening.mockRestore())).kind).toBe("cancelled");
    await until(() => server.connections.open === 1);
    expect(server.statements()).toEqual([]);
  });

  test("ends a connection that was still being opened", async () => {
    const [server, connection] = await start();
    const running = refusalOf(connection.execute("SELECT 1", { scope: "a" }));
    await closed(connection);
    await running;
    await until(() => server.connections.open === 0);
  });
});

test("an opening that is stopped leaves no connection", async () => {
  const server = await fakeRedshift({ auth: [wants(3)], greeting: [] });
  servers.push(server);
  const refusal = await refusalOf(open(server.port, { deadlineMs: 100 }));
  expect(refusal.kind).toBe("timeout");
  await until(() => server.connections.open === 0);
});
