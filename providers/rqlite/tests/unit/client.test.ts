/** The four requests as they leave, and what ends one or an answer of one. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient, type RequestBounds, type RqliteRequest } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { RqliteError } from "../../src/errors";
import { statementOf } from "../../src/texts";
import { BASIC, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, table, VERSION } from "../helpers/fake-server";

const READ: RqliteRequest = { route: "read", statements: [statementOf("SELECT 1")] };
const WRITE: RqliteRequest = { route: "write", statement: statementOf("DELETE FROM t") };
const MAY_HAVE = "rqlite may have carried it out. Look before you run it again.";

let server: FakeServer;
let client: Client;
const clientOf = (port: number, readOnly = false) =>
  createClient(
    readConnectionOptions({ connection: { host: "127.0.0.1", port, ...SIGN_IN } }),
    passThroughEgress(),
    readOnly,
  );
beforeAll(async () => {
  server = await fakeServer({ results: { "DELETE FROM t": { rows_affected: 2 } } });
  client = clientOf(server.port);
});
beforeEach(() => {
  server.requests.length = 0;
  server.routes.clear();
});
afterAll(async () => {
  client.close();
  await server.close();
});

const send = (request: RqliteRequest, bounds: Partial<RequestBounds> = {}, by = client) =>
  by.send(request, { signal: new AbortController().signal, timeoutMs: 5_000, ...bounds });

async function failure(work: Promise<unknown>): Promise<RqliteError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof RqliteError)) throw new Error(`expected a failure of the package, got ${String(error)}`);
  return error;
}

describe("the requests", () => {
  test("are these, word for word", async () => {
    server.routes.set("/status", { body: {} });
    server.routes.set("/nodes", { body: { nodes: [] } });
    const two = [statementOf("SELECT 1"), statementOf("SELECT 1;")];
    await send({ route: "read", statements: two }, { timeoutMs: 1_234.9 });
    await send(WRITE, { timeoutMs: 1_234.9 });
    await send({ route: "status" });
    await send({ route: "nodes" }, { timeoutMs: 1_234.9 });
    expect(server.requests.map(({ method, address, text }) => `${method} ${address} ${text}`)).toEqual([
      'POST /db/query?level=weak&blob_array=&db_timeout=1234ms&timeout=1234ms ["SELECT 1","SELECT 1"]',
      'POST /db/execute?blob_array=&timeout=6234ms ["DELETE FROM t"]',
      "GET /status ",
      "GET /nodes?ver=2&nonvoters=&timeout=1000ms ",
    ]);
    for (const { headers } of server.requests) expect(headers.authorization).toBe(`Basic ${BASIC}`);
    expect(server.requests[0]?.headers["content-type"]).toStartWith("application/json");
  });

  test("give the server a time even where less than a millisecond is left, and are none where nothing is", async () => {
    // On a server of its own: the read may still arrive when it was given up here.
    const own = await fakeServer();
    const by = clientOf(own.port);
    await send(READ, { timeoutMs: 0.4 }, by).catch(() => undefined);
    const late = await failure(send(WRITE, { timeoutMs: 0 }, by));
    expect(late).toMatchObject({ kind: "timeout", fate: "not-sent" });
    expect(late.message).toBe("No time was left to send the request. Nothing was run.");
    expect(own.requests.filter(({ path }) => path === "/db/execute")).toEqual([]);
    by.close();
    await own.close();
  });

  test("of a write leave no client that is read-only", async () => {
    const reader = clientOf(server.port, true);
    await expect(send(WRITE, {}, reader)).rejects.toThrow("read-only");
    expect(await send(READ, {}, reader)).toMatchObject({ version: "v10.11.1" });
    expect(server.requests.map(({ path }) => path)).toEqual(["/db/query"]);
    reader.close();
  });

  test("of a closed client leave nowhere", async () => {
    const closed = clientOf(server.port);
    closed.close();
    expect((await failure(send(WRITE, {}, closed))).message).toBe("The connection was closed. Nothing was run.");
    expect(server.requests).toEqual([]);
  });
});

describe("what became of a write is told by its answer", () => {
  test.each([
    [400, "bad request", undefined],
    [401, "", undefined],
    [405, "", undefined],
    [503, "leader not found\n", undefined],
    [500, "leader address: leader not found\n", undefined],
    [503, "busy", "unknown"],
    [500, "disk full", "unknown"],
    [418, "", "unknown"],
  ] as const)("status %d %j", async (status, body, fate) => {
    server.routes.set("/db/execute", { status, body });
    const refused = await failure(send(WRITE));
    expect(refused.fate).toBe(fate);
    expect(refused.message.endsWith(MAY_HAVE)).toBe(fate === "unknown");
  });

  test.each([
    [{ results: [{ error: "no such table: t" }] }, "answered"],
    [{ results: [], error: "disallowed pragma" }, undefined],
    [{ results: [], error: "read tcp: i/o timeout" }, "unknown"],
    [{ results: [], error: "dial tcp: lookup n1: server misbehaving" }, "unknown"],
    [{ results: [], error: "not leader" }, "unknown"],
    [{ results: [] }, "unknown"],
    [{ results: [{}, {}] }, "unknown"],
    [{ results: [{ done: true }] }, "unknown"],
    [{ results: "none" }, "unknown"],
    ["no JSON", "unknown"],
    [`"${BASIC}"`, "unknown"],
    [{ results: [{ rows_affected: 1 }], sent: BASIC }, "unknown"],
  ] as const)("body %j", async (body, fate) => {
    server.routes.set("/db/execute", { body });
    const ended = await send(WRITE).catch((error: unknown) => error);
    if (fate === "answered") return expect(ended).toMatchObject({ outcomes: [{ refusal: { kind: "query" } }] });
    expect(ended).toMatchObject({ name: "RqliteError", fate });
    expect((ended as RqliteError).message).not.toContain(BASIC);
  });

  test.each([
    "dial tcp: lookup n1 on 10.0.0.2:53: server misbehaving",
    "pool get: dial tcp 10.0.0.3:4002: connect: connection refused",
    "read protobuf length: EOF",
    "write protobuf bytes: write tcp 10.0.0.2:34582->10.0.0.3:4002: write: broken pipe",
    "node failed to process Execute on remote node at n1:4002: read protobuf length: EOF",
  ])("a leader that is lost is told without the addresses inside the cluster: %s", async (words) => {
    for (const answer of [{ body: { results: [], error: words } }, { status: 500, body: words }]) {
      server.routes.set("/db/execute", answer);
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await failure(send(WRITE))).message).toBe(`The node could not reach the leader. ${MAY_HAVE}`);
    }
    const silent = "node failed to process Execute on remote node at n1:4002: read tcp 10.0.0.3:4002: i/o timeout";
    server.routes.set("/db/execute", { status: 500, body: silent });
    expect(await failure(send(WRITE))).toMatchObject({ kind: "timeout", fate: "unknown" });
  });

  test("or by none: a cut connection, a redirect, an answer of another server", async () => {
    server.routes.set("/db/execute", (_request, response) => void response.destroy());
    expect(await failure(send(WRITE))).toMatchObject({ kind: "connection", fate: "unknown" });
    server.routes.set("/db/execute", { status: 307, headers: { ...VERSION, location: "/db/execute" } });
    expect(await failure(send(WRITE))).toMatchObject({ kind: "connection", fate: "unknown" });
    server.routes.set("/db/execute", { headers: {}, body: { results: [{}] } });
    expect((await failure(send(WRITE))).message).toContain(`not one of rqlite. Check Host and Port. ${MAY_HAVE}`);
    expect(server.requests).toHaveLength(3);
  });

  test("and nothing ran where nobody listens", async () => {
    const nowhere = clientOf(REFUSED_LOOPBACK_PORT);
    const refused = await failure(send(WRITE, {}, nowhere));
    expect(refused).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect(refused.message).toEndWith("Check Host, Port and the network path. Nothing was run.");
    nowhere.close();
  });
});

describe("a read", () => {
  test("ends with its signal and with its time, and says nothing of a write", async () => {
    server.routes.set("/db/query", () => undefined);
    const controller = new AbortController();
    const waiting = failure(send(READ, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    expect(await waiting).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    const late = await failure(send(READ, { timeoutMs: 30 }));
    expect(late).toMatchObject({ kind: "timeout", message: "The server did not answer within 1 second." });
  });

  test("whose time the server ended says so", async () => {
    server.routes.set("/db/query", { body: { results: [{ error: "query timeout" }] } });
    expect((await send(READ)).outcomes).toMatchObject([{ refusal: { kind: "timeout" } }]);
  });

  test("answers each statement in its order", async () => {
    server.results.set("SELECT 2", table(["2 integer"], [[2]]));
    const statements = ["SELECT 1", "SELECT 3", "SELECT 2"].map(statementOf);
    const { outcomes } = await send({ route: "read", statements });
    expect(outcomes).toMatchObject([
      { values: [[1]] },
      { refusal: { message: "no answer for SELECT 3." } },
      { values: [[2]] },
    ]);
  });
});

test("a write waits for no read", async () => {
  server.routes.set("/db/query", () => undefined);
  const controller = new AbortController();
  const reads = Array.from({ length: 8 }, () => failure(send(READ, { signal: controller.signal })));
  expect(await send(WRITE)).toMatchObject({ outcomes: [{ changed: 2 }] });
  controller.abort();
  expect((await Promise.all(reads)).every(({ kind }) => kind === "cancelled")).toBe(true);
});
