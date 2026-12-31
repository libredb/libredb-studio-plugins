/**
 * The client against a server of this process: what each call carries, how its end is read, and what bounds it. What a
 * connection to Google carries is in tests/integration/tls.test.ts, since that one is made over TLS alone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { openSpannerClient, type SpannerClient } from "../../src/client";
import { SpannerError, wasUnsent } from "../../src/errors";
import { ResultBudget } from "../../src/part-decoder";
import { SENTENCES } from "../../src/refusals";
import { type RpcName, RPCS, type UnaryName } from "../../src/rpc";
import { createSecrets } from "../../src/secrets";
import { passThroughEgress } from "../helpers/egress";
import { type FakeSpanner, type Script, startSpanner, stopServers, table, value } from "../helpers/fake-spanner";
import { DATABASE } from "../helpers/served";

const clients: SpannerClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  stopServers();
});

async function on(script: Script = {}): Promise<{ readonly fake: FakeSpanner; readonly client: SpannerClient }> {
  const fake = await startSpanner(script);
  const client = openSpannerClient({
    access: { kind: "emulator", host: "127.0.0.1", port: fake.port },
    databaseName: DATABASE,
    lookup: passThroughEgress().lookup,
    spoken: { emulator: true, instance: "test-instance", database: "shop", secrets: createSecrets([]) },
  });
  clients.push(client);
  return { fake, client };
}
const time = (ms = 5_000, signal = new AbortController().signal) => ({ deadline: Date.now() + ms, signal });
const failure = (work: Promise<unknown>): Promise<SpannerError> =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as SpannerError,
  );
const SESSION = `${DATABASE}/sessions/a b`;
const read = { single_use: { read_only: { strong: true } } } as const;

/** Each call with the request the package makes, and the field it is routed by. */
const CALLS: Readonly<Record<RpcName, readonly [object, string]>> = {
  CreateSession: [{ database: DATABASE, session: { creator_role: "reader" } }, "database"],
  DeleteSession: [{ name: SESSION }, "name"],
  BeginTransaction: [{ session: SESSION, options: { read_write: {} } }, "session"],
  Commit: [{ session: SESSION, transaction_id: Buffer.from("t") }, "session"],
  Rollback: [{ session: SESSION, transaction_id: Buffer.from("t") }, "session"],
  ExecuteStreamingSql: [{ session: SESSION, sql: "SELECT 1", transaction: read }, "session"],
  GetDatabaseDdl: [{ database: DATABASE }, "database"],
  UpdateDatabaseDdl: [{ database: DATABASE, statements: ["DROP TABLE T"], operation_id: "op_1" }, "database"],
  GetOperation: [{ name: `${DATABASE}/operations/op_1` }, "name"],
  CancelOperation: [{ name: `${DATABASE}/operations/op_1` }, "name"],
};

test.each(Object.entries(CALLS) as [RpcName, readonly [object, string]][])(
  "%s carries its database and its route, and no token to an emulator",
  async (name, [request, routedBy]) => {
    expect(Object.keys(CALLS).sort()).toEqual(Object.keys(RPCS).sort());
    const { fake, client } = await on();
    await (
      name === "ExecuteStreamingSql"
        ? client.stream(request as never, time(), new ResultBudget()).read()
        : client.call(name as UnaryName, request as never, time())
    ).catch(() => undefined);
    expect(fake.received.map((each) => each.name)).toEqual([name]);
    const routed = (request as Record<string, string>)[routedBy] as string;
    expect(fake.received[0]?.metadata).toEqual({
      "google-cloud-resource-prefix": DATABASE,
      "x-goog-request-params": `${routedBy}=${encodeURIComponent(routed)}`,
      "user-agent": expect.stringMatching(/^grpc-node-js\//),
    });
  },
);

test("a call that is not on the list cannot be made", async () => {
  const { fake, client } = await on();
  await expect(client.call("ExecuteBatchDml" as never, {} as never, time())).rejects.toBeInstanceOf(TypeError);
  expect(fake.received).toEqual([]);
});

describe("a call's end", () => {
  test("is the earlier one of the caller's and 30 seconds", async () => {
    const { fake, client } = await on();
    await client.call("GetDatabaseDdl", { database: DATABASE }, time(3_600_000));
    expect(fake.received[0]?.timeLeft).toBeLessThanOrEqual(30_000);
    expect(fake.received[0]?.timeLeft).toBeGreaterThan(25_000);
    const { client: slow } = await on({ wayMs: 300 });
    expect(await failure(slow.call("GetDatabaseDdl", { database: DATABASE }, time(30)))).toMatchObject({
      kind: "timeout",
    });
  });

  test("by the caller before it was sent is known as never sent", async () => {
    const { fake, client } = await on();
    const gone = new AbortController();
    gone.abort();
    const error = await failure(client.call("GetDatabaseDdl", { database: DATABASE }, time(5_000, gone.signal)));
    expect(wasUnsent(error)).toBe(true);
    expect(fake.received).toEqual([]);
  });

  test("of a server that is gone is the connection's", async () => {
    const { client } = await on();
    stopServers();
    const error = await failure(client.call("GetDatabaseDdl", { database: DATABASE }, time()));
    expect(error).toMatchObject({
      kind: "connection",
      message: expect.stringMatching(/^The emulator could not be reached/),
    });
  });

  test("a refused call goes out once", async () => {
    for (const status of [1, 2, 4, 8, 13, 14, 16]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { fake, client } = await on({ fate: () => ({ status, details: "no" }) });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await failure(client.call("GetDatabaseDdl", { database: DATABASE }, time()));
      expect(fake.count("GetDatabaseDdl")).toBe(1);
    }
  });
});

describe("a stream", () => {
  const session = `${DATABASE}/sessions/s1`;
  const open = async (script: Script) => {
    const it = await on(script);
    await it.client.call("CreateSession", { database: DATABASE, session: {} }, time());
    return it;
  };
  const start = (client: SpannerClient, budget = new ResultBudget(), signal?: AbortSignal) =>
    client.stream({ session, sql: "SELECT 1", transaction: read }, time(5_000, signal), budget);

  test("gives each part and then its end", async () => {
    const { client } = await open({ answer: () => [...table({ n: "INT64" }, [["1"]]), { values: [value("2")] }] });
    const stream = start(client);
    expect((await stream.read())?.values).toEqual(["1"]);
    expect((await stream.read())?.values).toEqual(["2"]);
    expect(await stream.read()).toBeUndefined();
  });

  test("that is cancelled ends at the server, and reads nothing more", async () => {
    const { fake, client } = await open({ answer: () => [...table({ n: "INT64" }, [["1"]]), "hold"] });
    const stream = start(client);
    await stream.read();
    stream.cancel();
    expect(await stream.read()).toBeUndefined();
    for (let waited = 0; fake.cancelled === 0 && waited < 100; waited += 1) {
      // oxlint-disable-next-line no-await-in-loop -- waits for the cancel to arrive.
      await Bun.sleep(5);
    }
    expect(fake.cancelled).toBe(1);
  });

  test("that is cancelled before its first read is never sent", async () => {
    const { fake, client } = await open({});
    const stream = start(client);
    stream.cancel();
    expect(await stream.read()).toBeUndefined();
    expect(fake.count("ExecuteStreamingSql")).toBe(0);
  });

  test("that is cancelled while its token is made is never sent", async () => {
    const gate = Promise.withResolvers<string>();
    const fake = await startSpanner();
    const client = openSpannerClient({
      access: {
        kind: "google",
        tokens: { token: () => gate.promise, forget: () => false, close: () => undefined },
        target: { host: "127.0.0.1", port: fake.port },
      },
      databaseName: DATABASE,
      lookup: passThroughEgress().lookup,
      spoken: { emulator: false, instance: "test-instance", database: "shop", secrets: createSecrets([]) },
    });
    clients.push(client);
    const stream = client.stream({ session: SESSION, sql: "SELECT 1", transaction: read }, time(), new ResultBudget());
    const reading = stream.read();
    stream.cancel();
    gate.resolve("ya29.made");
    // Opened all the same, it would fail on this server's missing TLS.
    expect(await reading).toBeUndefined();
  });

  test("with a part of more than 32 MiB is refused", async () => {
    const half = "x".repeat(17_000_000);
    const { client } = await open({ answer: () => table({ a: "STRING", b: "STRING" }, [[half, half]]) });
    expect(await failure(start(client).read())).toMatchObject({
      kind: "byte-budget-refusal",
      message: SENTENCES.largePart,
    });
  });

  test("past its budget ends with the budget's refusal", async () => {
    const { client } = await open({ answer: () => table({ a: "STRING" }, [["x".repeat(5_000)]]) });
    expect(await failure(start(client, new ResultBudget(undefined, 1_000)).read())).toMatchObject({
      kind: "byte-budget-refusal",
    });
  });
});

test("nothing is sent once the client is closed", async () => {
  const { fake, client } = await on();
  client.close();
  const error = await failure(client.call("GetDatabaseDdl", { database: DATABASE }, time()));
  expect(error).toMatchObject({ kind: "connection", message: "The connection was closed." });
  expect(wasUnsent(error)).toBe(true);
  expect(
    await failure(client.stream({ session: "s", sql: "x", transaction: read }, time(), new ResultBudget()).read()),
  ).toMatchObject({
    kind: "connection",
  });
  expect(fake.received).toEqual([]);
});
