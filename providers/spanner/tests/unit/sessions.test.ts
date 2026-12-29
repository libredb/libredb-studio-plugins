/** The pool of sessions: how many there are, who waits, and that none is left at the server. */
import { afterEach, describe, expect, test } from "bun:test";
import type { SpannerClient } from "../../src/client";
import { SpannerError } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import { createSecrets } from "../../src/secrets";
import { Sessions } from "../../src/sessions";

const DATABASE = "projects/p/instances/i/databases/d";

/** A server that makes and deletes sessions, each answer behind `gate` where one is set. */
class Server {
  readonly held = new Set<string>();
  readonly made: object[] = [];
  gate: Promise<void> | undefined;
  failure: SpannerError | undefined;
  readonly client = {
    call: async (name: string, request: { name: string; session: object }) => {
      if (name === "CreateSession") {
        const session = `s${this.made.push(request)}`;
        await this.gate;
        if (this.failure !== undefined) throw this.failure;
        this.held.add(session);
        return { name: session };
      }
      if (this.failure !== undefined) throw this.failure;
      if (!this.held.delete(request.name)) {
        const spoken = { emulator: false, instance: "i", database: "d", secrets: createSecrets([]) };
        throw refusalOf(5, `Session not found: ${request.name}`, {}, spoken);
      }
      return {};
    },
  } as unknown as SpannerClient;
}

let now = 0;
afterEach(() => {
  now = 0;
});
const pool = (server: Server, role?: string) =>
  new Sessions({ client: server.client, databaseName: DATABASE, role, now: () => now });
const time = (ms = 5_000, signal = new AbortController().signal) => ({ deadline: Date.now() + ms, signal });
const refusal = (work: Promise<unknown>): Promise<SpannerError> =>
  work.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as SpannerError,
  );

test("a session is used again, the last given back first, and is made with the role", async () => {
  const server = new Server();
  const sessions = pool(server, "reader");
  const [first, second] = [await sessions.take("statement", time()), await sessions.take("statement", time())];
  sessions.release(first);
  sessions.release(second);
  expect((await sessions.take("own", time())).name).toBe(second.name);
  expect((await sessions.take("statement", time())).name).toBe(first.name);
  expect(server.made).toEqual([
    { database: DATABASE, session: { creator_role: "reader" } },
    { database: DATABASE, session: { creator_role: "reader" } },
  ]);
});

test("the seventh waits its turn, and the two of the package's own never wait for a statement", async () => {
  const server = new Server();
  const sessions = pool(server);
  const statements = await Promise.all([0, 1, 2, 3].map(() => sessions.take("statement", time())));
  await Promise.all([0, 1].map(() => sessions.take("own", time())));
  expect(server.held.size).toBe(6);
  const order: number[] = [];
  const waiting = [1, 2].map((at) =>
    sessions.take("statement", time()).then((session) => {
      order.push(at);
      return session;
    }),
  );
  await Bun.sleep(5);
  expect(order).toEqual([]);
  for (const each of statements.slice(0, 2)) sessions.release(each);
  await Promise.all(waiting);
  expect(order).toEqual([1, 2]);
  expect(server.held.size).toBe(6);
});

test("one that waits too long, or goes away, leaves its place", async () => {
  const server = new Server();
  const sessions = pool(server);
  const [held] = await Promise.all([0, 1, 2, 3].map(() => sessions.take("statement", time())));
  expect(await refusal(sessions.take("statement", time(5)))).toMatchObject({ kind: "pool-exhausted" });
  const caller = new AbortController();
  const gone = sessions.take("statement", time(5_000, caller.signal));
  caller.abort(new Error("gone"));
  expect((await refusal(gone)).message).toBe("gone");
  sessions.release(held as never);
  expect((await sessions.take("statement", time())).name).toBe("s1");
});

describe("a caller that goes away while a session is made", () => {
  test("leaves the session to the next", async () => {
    const server = new Server();
    const gate = Promise.withResolvers<void>();
    server.gate = gate.promise;
    const sessions = pool(server);
    expect(await refusal(sessions.take("statement", time(5)))).toMatchObject({ kind: "timeout" });
    gate.resolve();
    await Bun.sleep(1);
    expect((await sessions.take("statement", time())).name).toBe("s1");
    expect(server.made).toHaveLength(1);
  });

  test("has it deleted where the connection was closed meanwhile", async () => {
    const server = new Server();
    const gate = Promise.withResolvers<void>();
    server.gate = gate.promise;
    const sessions = pool(server);
    await refusal(sessions.take("statement", time(5)));
    const closed = sessions.close(5_000);
    gate.resolve();
    await closed;
    expect(server.held.size).toBe(0);
  });
});

test("a session nobody used for 50 minutes is deleted, not used", async () => {
  const server = new Server();
  const sessions = pool(server);
  sessions.release(await sessions.take("statement", time()));
  now = 50 * 60_000;
  sessions.release(await sessions.take("statement", time()));
  expect(server.made).toHaveLength(1);
  now += 50 * 60_000 + 1;
  expect((await sessions.take("statement", time())).name).toBe("s2");
  await Bun.sleep(1);
  expect([...server.held]).toEqual(["s2"]);
});

test("a failed start gives its place back", async () => {
  const server = new Server();
  const sessions = pool(server);
  server.failure = new SpannerError("connection", "no");
  for (let nth = 0; nth < 6; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, more than there are places.
    expect((await refusal(sessions.take("statement", time()))).message).toBe("no");
  }
});

test("a dropped session is told as gone only where the server says so", async () => {
  const server = new Server();
  const sessions = pool(server);
  const session = await sessions.take("statement", time());
  expect(await sessions.drop(session)).toBe(true);
  // One the server does not know any more is gone too.
  expect(await sessions.drop(session)).toBe(true);
  const other = await sessions.take("statement", time());
  server.failure = new SpannerError("connection", "lost", { code: 14 });
  expect(await sessions.drop(other)).toBe(false);
});

test("a forgotten session frees its place once, and no request is sent", async () => {
  const server = new Server();
  const sessions = pool(server);
  const taken = await Promise.all([0, 1, 2, 3].map(() => sessions.take("statement", time())));
  sessions.forget(taken[0] as never);
  sessions.forget(taken[0] as never);
  sessions.release(taken[0] as never);
  await sessions.take("statement", time());
  expect(await refusal(sessions.take("statement", time(5)))).toMatchObject({ kind: "pool-exhausted" });
  expect(server.held.size).toBe(5);
});

test("a close deletes every session, those in use when they come back, and nobody gets another", async () => {
  const server = new Server();
  const sessions = pool(server);
  const taken = await Promise.all([0, 1, 2, 3].map(() => sessions.take("statement", time())));
  sessions.release(taken[0] as never);
  const waiting = [sessions.take("statement", time()), sessions.take("statement", time())];
  await waiting[0];
  const last = refusal(waiting[1] as Promise<unknown>);
  await sessions.close(1_000);
  expect(await last).toMatchObject({ kind: "connection" });
  for (const each of taken) sessions.release(each);
  await sessions.close(1_000);
  expect(server.held.size).toBe(0);
  expect(await refusal(sessions.take("own", time()))).toMatchObject({ kind: "connection" });
});

test("a session given back in the tick its waiter is stopped in frees a place", async () => {
  const server = new Server();
  const sessions = pool(server);
  const taken = await Promise.all([0, 1, 2, 3].map(() => sessions.take("statement", time())));
  const stopper = new AbortController();
  const waiting = refusal(sessions.take("statement", time(5_000, stopper.signal)));
  await Bun.sleep(1);
  stopper.abort();
  sessions.release(taken[0]!);
  await waiting;
  expect((await sessions.take("statement", time(50))).name).toBe(taken[0]!.name);
});
