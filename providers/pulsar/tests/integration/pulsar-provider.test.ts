/**
 * The served record against a server that answers as Pulsar: an open and what it is refused for, every call Studio
 * makes and which requests it sends, a connection that may not write, and what may never leave the package.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { batchEntry } from "../helpers/batch";
import { after } from "../helpers/client";
import { BASIC, TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import {
  type FakeOptions,
  type FakePulsar,
  fakePulsar,
  type FakeTopic,
  page,
  reason,
  texts,
} from "../helpers/pulsar-server";
import {
  callContext,
  type Opening,
  openContext,
  readResult,
  type ReadResult,
  refusalOf,
  served,
} from "../helpers/served";

const NAME = "acme/shop/orders";
const READ = { messages: { topic: NAME } };
const LETS_GO: FakeTopic = { retention: { retentionTimeInMinutes: 0, retentionSizeInMB: 0 } };
const TOPICS: Record<string, FakeTopic> = {
  [NAME]: { ledgers: [["7", texts(5)]], cursors: ["a"], subscriptions: { a: { type: "Shared" } } },
  "acme/shop/parts": { partitions: 2 },
  "acme/shop/parts-partition-0": { ledgers: [["8", texts(1)]] },
  "acme/shop/parts-partition-1": { ledgers: [["9", texts(1)]] },
};

const unhandled: unknown[] = [];
const seen = (error: unknown) => unhandled.push(error);
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", seen);
});
afterEach(async () => {
  await Bun.sleep(5);
  process.off("unhandledRejection", seen);
  expect(unhandled).toEqual([]);
});

async function start(options: FakeOptions = {}): Promise<FakePulsar> {
  const server = await fakePulsar({ topics: TOPICS, ...options });
  after(() => server.close());
  return server;
}

const opening = async (server: FakePulsar, more?: Opening) => served().open(openContext(server.port, more));

async function session(options: FakeOptions = {}, more: Opening = {}) {
  const server = await start(options);
  const provider = served();
  const { handle } = await provider.open(openContext(server.port, more));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (isOpen) await provider.close(handle, callContext());
    isOpen = false;
  };
  after(close);
  const run = async (request: unknown, runId?: string): Promise<ReadResult> => {
    const statement = typeof request === "string" ? request : JSON.stringify(request);
    const asked = { statement, page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) } as const;
    const answer = await provider.console?.execute?.(handle, asked, callContext());
    if (answer === undefined) throw new Error("execute is not served");
    return readResult(answer);
  };
  return { server, provider, handle, run, close };
}

type Session = Awaited<ReturnType<typeof session>>;

/** Every call of Studio's but a run of the editor's, one after another. */
async function everyCall({ provider, handle }: Session): Promise<string> {
  const context = callContext();
  const tree = (request: object) => provider.objects?.tree?.(handle, request as never, context);
  const container = ["acme", "shop"];
  const answers: unknown[] = [];
  for (const request of [
    { action: "containers" },
    { action: "containers", parent: ["acme"] },
    { action: "count", container },
    ...["topic", "partitioned_topic", "scalable_topic"].flatMap((kind) => [
      { action: "list", container, kind },
      { action: "describeMany", container, kind },
    ]),
    { action: "describe", path: [...container, "orders"], kind: "topic" },
    { action: "describe", path: [...container, "parts"], kind: "partitioned_topic" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another.
    answers.push(await tree(request));
  }
  answers.push(
    await provider.objects?.source?.(handle, { path: [...container, "orders"], kind: "topic" }, context),
    await provider.objects?.source?.(handle, { path: [...container, "parts"], kind: "partitioned_topic" }, context),
    await provider.monitoring?.panel?.(handle, { panel: "overview" }, context),
    await provider.testConnection?.check?.(handle, context),
    await provider.health?.(handle, context),
  );
  return JSON.stringify(answers);
}

describe("an open", () => {
  test("asks whether the server is ready and its version, and opens no topic", async () => {
    const { server } = await session();
    expect(server.asked()).toEqual(["ready", "version"]);
  });

  test("that is refused says why and leaves no socket behind", async () => {
    const server = await start({ answers: { ready: page(401) } });
    expect(await refusalOf(opening(server))).toEqual({
      kind: "authentication",
      message: "The server refused the sign-in: it is missing, wrong or has expired.",
    });
    while (server.sockets.open > 0) {
      // oxlint-disable-next-line no-await-in-loop -- waits until the server saw the socket close.
      await Bun.sleep(1);
    }
  });

  test("that is stopped, or whose time is over, ends at once", async () => {
    const server = await start({ answers: { ready: () => "stall" } });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect((await refusalOf(opening(server, { signal: stop.signal }))).kind).toBe("cancelled");
    const started = performance.now();
    expect((await refusalOf(opening(server, { deadlineMs: 60 }))).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("dials through the egress service, whose refusal is the one the caller sees", async () => {
    const server = await start();
    const refusal = new Error("This address is blocked.");
    const thrown = await opening(server, { egress: throwingEgress(refusal) }).then(String, (error: Error) => error);
    expect(thrown).toBe(refusal);
    expect((await refusalOf(opening(server, { egress: null }))).kind).toBe("config");
    expect(server.sockets.dialled).toBe(0);
    const egress = loopbackEgress();
    await opening(server, { egress, connection: { host: "localhost" } });
    expect(new Set(egress.asked)).toEqual(new Set(["localhost"]));
  });
});

test("no call but a run of the editor's opens a topic, and none sends anything but the reads of the table", async () => {
  const open = await session();
  await everyCall(open);
  expect(open.server.asked().length).toBeGreaterThan(25);
  expect(open.server.opened()).toEqual([]);
  for (const request of [
    READ,
    { messages: { topic: NAME, from: "last" } },
    { messages: { topic: NAME, from: { time: "2026-12-01T00:00:00Z" } } },
    { messages: { topic: NAME, from: { id: "7:2" }, mayOpen: true } },
    { messages: { topic: "acme/shop/parts", partition: 1 } },
    { subscriptions: { topic: NAME } },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    expect((await open.run(request)).rows.length).toBeGreaterThan(0);
  }
  // The name of a request the server does not know as one of the table's is its method and path.
  expect(open.server.asked().filter((name) => name.includes("/"))).toEqual([]);
  expect(new Set(open.server.requests.map(({ method }) => method))).toEqual(new Set(["GET", "HEAD"]));
});

describe("a connection that may not write", () => {
  test.each([{ readOnly: true, sendsStatements: false }, { refuseWrites: true }])(
    "takes no mayOpen, and reads where the settings keep everything: %j",
    async (policy) => {
      const { run, server } = await session({}, { policy });
      expect((await run(READ)).rows).toHaveLength(5);
      const before = server.requests.length;
      for (const request of [
        { messages: { topic: NAME, mayOpen: true } },
        { subscriptions: { topic: NAME, mayOpen: true } },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one run after another.
        expect(await refusalOf(run(request))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      }
      expect(server.requests.length).toBe(before);
      server.topics.set(NAME, { ...TOPICS[NAME], ...LETS_GO });
      const opened = server.opened().length;
      expect((await refusalOf(run(READ))).message).toEndWith(
        "A read-only connection reads only topics whose settings keep everything.",
      );
      expect(server.opened()).toHaveLength(opened);
    },
  );

  test("is told by Test Connection where it can read no message", async () => {
    const { provider, handle } = await session(
      { answers: { "subscription-expiry": reason(403, "MARKER") } },
      { policy: { refuseWrites: true }, connection: { password: TOKEN, database: "acme", schema: "shop" } },
    );
    const { cautions } = (await provider.testConnection?.check?.(handle, callContext())) ?? { cautions: [] };
    expect(cautions.map(({ text }) => text)).toEqual([
      "This user may not read the settings of topics, which a tenant administrator may, so this read-only connection reads no messages.",
    ]);
  });
});

describe("a stop", () => {
  test("by a cancel ends the run of its name, and says whether there was one", async () => {
    const { run, server, provider, handle } = await session();
    const cancel = () => provider.console?.cancel?.(handle, { runId: "one" }, callContext());
    expect(await cancel()).toEqual({ cancelled: false });
    const { promise, resolve } = Promise.withResolvers<void>();
    server.answers.set("ledgers", () => {
      resolve();
      return "stall";
    });
    const stopped = refusalOf(run(READ, "one"));
    await promise;
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await stopped).toEqual({ kind: "cancelled", message: "The run was stopped." });
    server.answers.clear();
    expect((await run(READ, "one")).rows).toHaveLength(5);
    expect(await cancel()).toEqual({ cancelled: false });
  });

  test("by the close ends every call that waits", async () => {
    const { run, server, close } = await session();
    server.answers.set("ledgers", () => "stall");
    const waiting = refusalOf(run(READ));
    while (server.opened().length === 0) {
      // oxlint-disable-next-line no-await-in-loop -- waits until the request is out.
      await Bun.sleep(1);
    }
    await close();
    expect((await waiting).kind).toBe("connection");
  });

  test("by the statement timeout is a failure of the time, and no stop", async () => {
    const { run } = await session({ answers: { ledgers: () => "stall" } }, { statementTimeoutMs: 40 });
    expect((await refusalOf(run(READ))).kind).toBe("timeout");
  });
});

describe("a sign-in", () => {
  const base64 = Buffer.from(`${BASIC.user}:${BASIC.password}`).toString("base64");

  test.each([
    ["a token", { password: TOKEN }, [TOKEN]],
    ["a password", BASIC, [BASIC.password, base64]],
  ] as const)(
    "by %s is in no answer, error or caution, though the server says it",
    async (_what, connection, secrets) => {
      const open = await session({}, { connection });
      const quiet = await everyCall(open);
      for (const secret of secrets) {
        expect(quiet).not.toContain(secret);
        const told: unknown[] = [];
        const entry = batchEntry([{ value: `x ${secret}`, key: secret }]);
        open.server.topics.set(NAME, { ledgers: [["7", [{ body: secret }, entry]]] });
        // oxlint-disable-next-line no-await-in-loop -- one run after another.
        const { rows } = await open.run(READ);
        expect(rows.map(({ state }) => state)).toEqual([
          "withheld: holds the sign-in of this connection",
          "withheld: holds the sign-in of this connection",
        ]);
        told.push(rows);
        for (const answer of [
          { body: { a: secret } },
          reason(500, secret),
          reason(403, secret),
          { status: 307, headers: { location: `http://${encodeURIComponent(secret)}/` } },
        ]) {
          for (const name of ["partitions", "topics", "tenants"]) open.server.answers.set(name, answer);
          const { provider, handle } = open;
          const container = ["acme", `n${told.length}`];
          told.push(
            // oxlint-disable-next-line no-await-in-loop -- one after another, since the answers change.
            await Promise.allSettled([
              open.run(READ),
              provider.objects?.tree?.(handle, { action: "list", container, kind: "topic" }, callContext()),
              provider.objects?.tree?.(handle, { action: "containers" }, callContext()),
              provider.testConnection?.check?.(handle, callContext()),
            ]).then((all) => all.map((each) => (each.status === "fulfilled" ? each.value : String(each.reason)))),
          );
        }
        open.server.answers.clear();
        expect(JSON.stringify(told)).not.toContain(secret);
      }
    },
  );

  test("goes to the connection's own address alone: no redirect is followed", async () => {
    const other = await start();
    const { run, server } = await session();
    const headers = { location: `http://127.0.0.1:${other.port}/admin/v2/persistent/${NAME}/internalStats` };
    server.answers.set("ledgers", { status: 307, headers, body: "" });
    const refused = await refusalOf(run(READ));
    expect(refused).toEqual({
      kind: "connection",
      message:
        "The address answers with a redirect, and Studio does not follow it. Either another broker serves this topic: enter the address of the Pulsar proxy. Or the address takes TLS alone: choose an SSL mode under SSL / TLS.",
    });
    expect(other.sockets.dialled).toBe(0);
  });
});

test("a request that is not read is refused before anything is sent", async () => {
  const { run, server } = await session();
  const before = server.requests.length;
  for (const text of ["{}", "SELECT 1", '{"produce":{"topic":"a/b/c"}}', '{"messages":{"topic":"a.b"}}']) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    expect(await refusalOf(run(text))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  expect(server.requests.length).toBe(before);
});
