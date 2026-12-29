/** The one module that sends: what a request carries, what an answer becomes, and each way a write can end. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient } from "../../src/client";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { ConsulError } from "../../src/errors";
import type { ConsulRequest } from "../../src/requests";
import { type ConsulServer, consulServer } from "../helpers/consul-server";
import { SIGN_IN, TOKEN } from "../helpers/credentials";
import { loopbackEgress, passThroughEgress } from "../helpers/egress";
import { until } from "../helpers/until";

let server: ConsulServer;
let clients: Client[] = [];

beforeEach(async () => {
  server = await consulServer();
});
afterEach(async () => {
  for (const each of clients) each.close();
  clients = [];
  await server.close();
});

const PUT: ConsulRequest = { name: "put", key: "a", value: Buffer.from("1"), flags: "0" };
const READ: ConsulRequest = { name: "read", keys: ["a"] };
const MAY_HAVE_RUN = "The write may have been carried out. Read the keys before you send it again.";

function clientOf(
  fields: Record<string, string | number | boolean> = {},
  { readOnly = false, port = server.port } = {},
) {
  const connection = { host: "127.0.0.1", port, ...fields } as ConnectionInput["connection"];
  const client = createClient(readConnectionOptions({ connection }), passThroughEgress(), readOnly);
  clients.push(client);
  return client;
}

const never = () => new AbortController().signal;
const send = (client: Client, request: ConsulRequest, timeoutMs = 10_000, signal = never()) =>
  client.send(request, { signal, timeoutMs });

async function failure(sent: Promise<unknown>): Promise<ConsulError> {
  const error = await sent.then(
    (answer) => new Error(`expected a failure, got ${JSON.stringify(answer)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ConsulError)) throw error;
  return error;
}

describe("a request", () => {
  test("carries the token in its header alone, and the datacenter in its address", async () => {
    const client = clientOf({ ...SIGN_IN, database: "dc2" });
    await send(client, READ);
    await send(client, { name: "names", prefix: "" });
    await send(client, { name: "version" });
    expect(server.asked()).toEqual(["PUT /v1/txn?dc=dc2", "GET /v1/kv/?keys=&dc=dc2", "GET /v1/agent/version"]);
    for (const { headers, target, text } of server.requests) {
      expect(headers["x-consul-token"]).toBe(TOKEN);
      expect(headers.authorization).toBeUndefined();
      expect(target + text).not.toContain("fixture-token");
    }
  });

  test("without a token carries no header of one", async () => {
    await send(clientOf(), READ);
    expect(server.requests[0]?.headers).not.toHaveProperty("x-consul-token");
  });

  test("dials through the call's egress service", async () => {
    const egress = loopbackEgress();
    const connection = { host: "agent.invalid", port: server.port };
    const client = createClient(readConnectionOptions({ connection }), egress, false);
    clients.push(client);
    await send(client, { name: "leader" });
    await send(client, PUT);
    expect([...new Set(egress.resolved)]).toEqual(["agent.invalid"]);
  });

  test("of a write does not wait for the reads that are out", async () => {
    server.take = ({ path }) => (path === "/v1/catalog/nodes" ? null : undefined);
    const client = clientOf();
    const stopping = new AbortController();
    const reads = Array.from({ length: 6 }, () => failure(send(client, { name: "nodes" }, 10_000, stopping.signal)));
    await send(client, PUT, 2_000);
    expect(server.store.get("a")?.value.toString()).toBe("1");
    expect(server.requests.filter(({ path }) => path === "/v1/catalog/nodes").length).toBeLessThanOrEqual(4);
    stopping.abort();
    expect((await Promise.all(reads)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
  });
});

test("a connection that is read-only sends no write, also past the gate of the editor", async () => {
  const client = clientOf({}, { readOnly: true });
  const writes: ConsulRequest[] = [PUT, { name: "delete", key: "a" }, { name: "deleteTree", prefix: "a" }];
  for (const request of writes) {
    // oxlint-disable-next-line no-await-in-loop -- one after another, so the count below is of each.
    await expect(send(client, request)).rejects.toThrow("read-only");
  }
  expect(server.requests).toEqual([]);
  await send(client, READ);
  expect(server.asked()).toEqual(["PUT /v1/txn"]);
});

describe("an answer", () => {
  test("says whether it is whole, by the header or in its body", async () => {
    server.seed("a", "1");
    const client = clientOf(SIGN_IN);
    expect((await send(client, { name: "names", prefix: "" })).whole).toBe("yes");
    server.seed("b", "2");
    server.hidden.add("b");
    expect((await send(client, { name: "names", prefix: "" })).whole).toBe("no");
    expect((await send(client, { name: "read", keys: ["a", "b"] })).whole).toBe("no");
  });

  test("without a token is not known to be whole where the agent denies by default", async () => {
    server.take = () => ({ body: [], headers: { "x-consul-default-acl-policy": "deny" } });
    expect(await send(clientOf(), { name: "nodes" })).toMatchObject({ whole: "unknown", defaultPolicy: "deny" });
    expect((await send(clientOf(SIGN_IN), { name: "nodes" })).whole).toBe("yes");
  });

  test("of no names is an empty list, and another 404 is a refusal", async () => {
    expect((await send(clientOf(), { name: "names", prefix: "none/" })).body).toEqual([]);
    server.take = () => ({ status: 404, body: "Invalid URL path: not a recognized HTTP API endpoint" });
    expect((await failure(send(clientOf(), { name: "names", prefix: "" }))).message).toContain(
      "does not know this request",
    );
    for (const body of ["<html>Not Found</html>", '["a"]']) {
      server.take = () => ({ status: 404, body });
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      expect((await failure(send(clientOf(), { name: "names", prefix: "" }))).message).toBe(
        "The server answered HTTP 404 without a word of Consul. Check Host and Port.",
      );
    }
  });

  test("of a datacenter that is not healthy is an answer, and a limit of requests is none", async () => {
    server.take = () => ({ status: 429, body: { Healthy: false } });
    expect((await send(clientOf(), { name: "autopilot" })).body).toEqual({ Healthy: false });
    server.take = () => ({ status: 429, body: "rate limit exceeded, try again later or against a different server" });
    expect((await failure(send(clientOf(), { name: "autopilot" }))).message).toContain("request_limits");
  });

  test("keeps every digit", async () => {
    server.seed("a", "1", { flags: "18446744073709551615" });
    const { body } = await send(clientOf(), READ);
    expect(JSON.stringify(body)).toContain('"Flags":18446744073709551615');
  });

  test("that repeats the token is not handed on, in whatever place of a value it stands", async () => {
    const client = clientOf(SIGN_IN);
    for (const before of ["", "x", "xy", "xyz"]) {
      server.seed("a", `${before}${TOKEN}${before}!`);
      // oxlint-disable-next-line no-await-in-loop -- one value after another in one key.
      expect((await failure(send(client, READ))).message).toContain("repeats the ACL token of this connection");
    }
    server.take = () => ({ body: { web: [TOKEN] } });
    expect((await failure(send(client, { name: "services" }))).message).toContain("repeats the ACL token");
    const escaped = [...TOKEN].map((each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    server.take = () => ({ body: `{"web":["${escaped}"]}` });
    expect((await failure(send(client, { name: "services" }))).message).toContain("repeats the ACL token");
    expect((await failure(send(client, PUT))).message).toEndWith(MAY_HAVE_RUN);
  });

  test("is not searched for a short token, which an ordinary one holds by chance", async () => {
    server.seed("a", "a short one");
    expect((await send(clientOf({ password: "short" }), READ)).body).toHaveProperty("Results");
  });

  test("of another form, encoding or depth is refused", async () => {
    const client = clientOf();
    server.take = () => ({ body: "<html>" });
    expect((await failure(send(client, { name: "nodes" }))).message).toBe(
      "The server's answer is not one of Consul. Check Host and Port.",
    );
    server.take = () => ({ body: "[]", headers: { "content-encoding": "gzip" } });
    expect((await failure(send(client, { name: "nodes" }))).message).toContain("not one of Consul");
    server.take = () => ({ body: "[".repeat(33) + "]".repeat(33) });
    expect((await failure(send(client, { name: "nodes" }))).message).toContain("deeper than 32 levels");
    expect((await failure(send(client, PUT))).message).toBe(
      `The answer nests deeper than 32 levels, the most one request may take. ${MAY_HAVE_RUN}`,
    );
  });

  test("that sends elsewhere is not followed", async () => {
    const other = await consulServer();
    server.take = () => ({ status: 307, headers: { location: `http://127.0.0.1:${other.port}/v1/txn` } });
    const client = clientOf(SIGN_IN);
    expect((await failure(send(client, READ))).message).toContain("redirect, which is not followed");
    expect((await failure(send(client, PUT))).message).toEndWith(MAY_HAVE_RUN);
    expect(other.requests).toEqual([]);
    await other.close();
  });
});

describe("a write that has no answer", () => {
  test("was not carried out where nobody listens", async () => {
    const port = REFUSED_LOOPBACK_PORT;
    const error = await failure(send(clientOf({}, { port }), PUT));
    expect(error.message).toEndWith("Check Host, Port and the network path. Nothing was written.");
    expect(error).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect((await failure(send(clientOf({}, { port }), READ))).message).not.toContain("written");
  });

  test("was not carried out where the host has no address", async () => {
    const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND agent.invalid"), {
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
    });
    const lookup = (_name: string, _options: object, callback: (error: Error) => void) =>
      setImmediate(() => callback(unknown));
    const connection = { host: "agent.invalid", port: server.port };
    const egress = { lookup: () => lookup } as unknown as ReturnType<typeof passThroughEgress>;
    const client = createClient(readConnectionOptions({ connection }), egress, false);
    clients.push(client);
    const error = await failure(send(client, PUT));
    expect(error).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect(error.message).toEndWith("Check Host, Port and the network path. Nothing was written.");
  });

  test("was not carried out where the time ends before it is sent, and says what to look at", async () => {
    // A handshake nobody answers holds the request, as a host that never answers the connect does.
    const held: Socket[] = [];
    const silent = createServer((socket) => {
      socket.on("error", () => undefined);
      held.push(socket);
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const connection = { host: "127.0.0.1", port: (silent.address() as AddressInfo).port };
    const options = readConnectionOptions({ connection, tls: { mode: "require" } });
    const client = createClient(options, passThroughEgress(), false);
    clients.push(client);
    try {
      const told = "The request could not be sent within 1 second. Check Host, Port and the network path.";
      expect(await failure(send(client, PUT, 300))).toMatchObject({
        kind: "timeout",
        fate: "not-sent",
        message: `${told} Nothing was written.`,
      });
      expect(await failure(send(client, READ, 300))).toMatchObject({ kind: "timeout", message: told });
    } finally {
      for (const socket of held) socket.destroy();
      silent.close();
    }
  });

  test("may have been carried out where the answer is too large", async () => {
    server.take = () => ({ body: Buffer.alloc(33 * 1_048_576, " ").toString() });
    const error = await failure(send(clientOf(), PUT));
    expect(error).toMatchObject({ kind: "byte-budget-refusal", fate: "unknown" });
    expect(error.message).toBe(`The answer is larger than 32 MiB, the most one request may take. ${MAY_HAVE_RUN}`);
  });

  test("lets go of its connection, as one that was answered does", async () => {
    const client = clientOf();
    const started = performance.now();
    await send(client, PUT);
    await until(() => server.sockets.open === 0);
    server.take = () => ({ status: 500, body: "no" });
    await failure(send(client, PUT));
    await until(() => server.sockets.open === 0);
    expect(server.sockets.dialled).toBe(2);
    // An idle one that is kept ends by itself after some seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("may have been carried out where the connection ends behind it", async () => {
    server.take = (_request, response) => {
      response.socket?.destroy();
      return null;
    };
    const error = await failure(send(clientOf(), PUT));
    expect(error.message).toEndWith(MAY_HAVE_RUN);
    expect(error).toMatchObject({ kind: "connection", fate: "unknown" });
    expect(server.writes()).toBe(1);
  });

  test("may have been carried out where it takes too long", async () => {
    server.take = () => null;
    const error = await failure(send(clientOf(), PUT, 300));
    expect(error).toMatchObject({ kind: "timeout", fate: "unknown" });
    expect(error.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
    expect((await failure(send(clientOf(), READ, 300))).message).toBe("The server did not answer within 1 second.");
  });

  test("was not sent where no time is left, the run was stopped, or the connection is closed", async () => {
    const client = clientOf();
    expect(await failure(send(client, PUT, 0))).toMatchObject({
      kind: "timeout",
      fate: "not-sent",
      message: "No time was left to send the request. Nothing was written.",
    });
    expect(await failure(send(client, PUT, 1_000, AbortSignal.abort()))).toMatchObject({
      kind: "cancelled",
      fate: "not-sent",
      message: "The request was cancelled. Nothing was written.",
    });
    client.close();
    expect(await failure(send(client, PUT))).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect(await failure(send(client, READ))).toMatchObject({
      fate: undefined,
      message: "The connection was closed before the request was sent.",
    });
    expect(server.requests).toEqual([]);
  });

  test("may have been carried out where the connection is closed while it is out", async () => {
    const client = clientOf();
    server.take = () => {
      client.close();
      return null;
    };
    expect((await failure(send(client, PUT))).message).toBe(
      `The connection was closed before the server answered. ${MAY_HAVE_RUN}`,
    );
  });
});

describe("a stop", () => {
  test("ends a read at once, and leaves a write that is out its answer", async () => {
    let answer: (() => void) | undefined;
    const arrived = Promise.withResolvers<void>();
    server.take = () =>
      new Promise((resolve) => {
        arrived.resolve();
        answer = () => resolve({ body: { Results: [], Errors: null } });
      });
    const client = clientOf();
    const [reading, writing] = [new AbortController(), new AbortController()];
    const read = failure(send(client, READ, 10_000, reading.signal));
    await arrived.promise;
    reading.abort();
    expect(await read).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    const written = send(client, PUT, 10_000, writing.signal);
    await until(() => server.writes() > 0);
    writing.abort();
    await Bun.sleep(50);
    answer?.();
    expect((await written).body).toEqual({ Results: [], Errors: null });
  });

  test("waits five seconds for the answer to a write, and no longer", async () => {
    server.take = () => null;
    const stopping = new AbortController();
    const written = failure(send(clientOf(), PUT, 20_000, stopping.signal));
    await until(() => server.writes() > 0);
    const started = performance.now();
    stopping.abort();
    expect(await written).toMatchObject({ kind: "cancelled", fate: "unknown" });
    const took = performance.now() - started;
    expect(took).toBeGreaterThan(4_900);
    expect(took).toBeLessThan(6_000);
  }, 10_000);

  test("lets go of its timer once the write is answered, and of the signal", async () => {
    let answer: (() => void) | undefined;
    server.take = (_request, response) => {
      answer = () => response.end('{"Results":[],"Errors":null}');
      return null;
    };
    const stopping = new AbortController();
    const started = spyOn(globalThis, "setTimeout");
    const ended = spyOn(globalThis, "clearTimeout");
    try {
      const written = send(clientOf(), PUT, 10_000, stopping.signal);
      await until(() => server.writes() > 0);
      stopping.abort();
      const waits = started.mock.calls.flatMap(([, ms], at) => (ms === 5_000 ? [started.mock.results[at]?.value] : []));
      expect(waits).toHaveLength(1);
      answer?.();
      await written;
      expect(ended.mock.calls.some(([timer]) => timer === waits[0])).toBe(true);
    } finally {
      started.mockRestore();
      ended.mockRestore();
    }
    const unstopped = new AbortController();
    server.take = undefined;
    await send(clientOf(), PUT, 10_000, unstopped.signal);
    expect(getEventListeners(unstopped.signal, "abort")).toEqual([]);
  });
});

test("a text of the server is shown as one line, and withheld where it holds the token", () => {
  const client = clientOf(SIGN_IN);
  expect(client.shows("2.1.1\u202e")).toBe("2.1.1\\u202e");
  expect(client.shows(`x ${TOKEN}`)).toContain("withheld");
});

test("nothing is dialled before the first request", async () => {
  clientOf();
  await Bun.sleep(20);
  expect(server.sockets.dialled).toBe(0);
});
