/** The client over a real socket: what a request looks like on the wire, and what each way to fail is told as. */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient, type QuestdbRequest } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { QuestdbError } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, fakeServer, type FakeServer, type Handler } from "../helpers/fake-server";

const closes: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

function clientOf(port: number, connection: Record<string, unknown> = SIGN_IN): Client {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port, ...connection } as never });
  const client = createClient(options, passThroughEgress());
  closes.push(() => client.close());
  return client;
}

async function serving(answers: Readonly<Record<string, Handler>>): Promise<FakeServer> {
  const server = await fakeServer(answers);
  closes.push(() => server.close());
  return server;
}

/** A server that writes `bytes` for the first request of a socket and closes it, or leaves it open. */
async function writing(bytes: string, keep = false): Promise<number> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => (keep ? socket.write(bytes) : socket.end(bytes)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closes.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

const SELECT: QuestdbRequest = { route: "exec", sql: "SELECT 1" };
const bounds = (timeoutMs = 5_000) => ({ signal: new AbortController().signal, timeoutMs });

async function failure(work: Promise<unknown>): Promise<QuestdbError> {
  return work.then(
    () => {
      throw new Error("nothing was refused");
    },
    (error: unknown) => error as QuestdbError,
  );
}

describe("a request", () => {
  test("is one GET with the statement in its address, its time and the sign-in, and no trace of a web page", async () => {
    const server = await serving({});
    const sql = "SELECT 'a+b&c=d#e%20f ü \u{1f600}\n' -- x";
    server.answers.set(`exec ${sql}`, { body: { ddl: "OK" } });
    await clientOf(server.port).send({ route: "exec", sql, limit: "1,5" }, bounds(1_234.5));
    const [{ method, path, address, params, headers }] = server.requests as [(typeof server.requests)[number]];
    expect([method, path]).toEqual(["GET", "/exec"]);
    // A plus sign is no space to every server and proxy.
    expect(address).toContain("query=SELECT%20%27a%2Bb%26c%3Dd%23e%2520f%20");
    expect(params).toEqual({ query: sql, limit: "1,5", quoteLargeNum: "true" });
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
      "statement-timeout": "1235",
    });
    expect(Object.keys(headers)).not.toContain("origin");
    expect(Object.keys(headers).filter((name) => name.startsWith("sec-"))).toEqual([]);
  });

  test("goes to a fixed address for each route, without a sign-in where there is none", async () => {
    const server = await serving({ validate: { body: { queryType: "EXPLAIN" } } });
    const client = clientOf(server.port, {});
    await client.send({ route: "settings" }, bounds());
    await client.send({ route: "validate", sql: "x" }, bounds());
    expect(server.requests.map(({ path, params }) => [path, params])).toEqual([
      ["/settings", {}],
      ["/api/v1/sql/validate", { query: "x" }],
    ]);
    expect(server.requests.some(({ headers }) => "authorization" in headers || "statement-timeout" in headers)).toBe(
      false,
    );
  });

  test("is not sent once its time is over", async () => {
    const server = await serving({});
    for (const timeoutMs of [0, -5]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(clientOf(server.port).send(SELECT, bounds(timeoutMs)))).toMatchObject({ kind: "timeout" });
    }
    expect(server.requests).toEqual([]);
  });
});

describe("a failure", () => {
  test.each([
    ["an error with a status", errorAnswer(400, "It failed"), "query", "It failed."],
    ["an error in a 200", errorAnswer(200, "It failed"), "query", "It failed."],
    ["no JSON", { body: "<html>" }, "connection", "The answer is not one of QuestDB. Check Host and Port."],
    ["a list", { body: [] }, "connection", "The answer is not one of QuestDB. Check Host and Port."],
    [
      "a redirect",
      { status: 302, headers: { location: "http://127.0.0.1:1/" } },
      "connection",
      "The server answered with a redirect, which is not followed",
    ],
    ["an answer with the sign-in in it", { body: { ddl: BASIC } }, "connection", "The server's answer repeats"],
    ["an answer too large", { body: `{"x":"${"x".repeat(17 * 1_048_576)}"}` }, "byte-budget-refusal", "larger than 16"],
    ["an answer of too many parts", { body: `[${"0,".repeat(2_000_001)}0]` }, "byte-budget-refusal", "2,000,000"],
  ] as const)("%s", async (_name, answer, kind, sentence) => {
    const server = await serving({ "exec SELECT 1": answer });
    const found = await failure(clientOf(server.port).send(SELECT, bounds()));
    expect(found).toMatchObject({ kind });
    expect(found.message).toContain(sentence);
    expect(found.message).not.toContain(PASSWORD);
    expect(server.requests).toHaveLength(1);
  });

  test("a server that does not answer in time, and a cancel", async () => {
    const server = await serving({ "exec SELECT 1": () => undefined });
    const client = clientOf(server.port);
    expect(await failure(client.send(SELECT, bounds(80)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
      facts: { unsettled: true },
    });
    const controller = new AbortController();
    const waiting = failure(client.send(SELECT, { signal: controller.signal, timeoutMs: 5_000 }));
    setTimeout(() => controller.abort(), 30);
    expect(await waiting).toMatchObject({ kind: "cancelled", facts: { unsettled: true } });
  });

  test("a closed client says so, and nobody at the port is no statement's doubt", async () => {
    const server = await serving({ "exec SELECT 1": () => undefined });
    const client = clientOf(server.port);
    const waiting = failure(client.send(SELECT, bounds()));
    setTimeout(() => client.close(), 30);
    expect(await waiting).toMatchObject({
      kind: "connection",
      message: "The connection was closed while the request was out.",
    });
    const { kind, message, facts } = await failure(clientOf(REFUSED_LOOPBACK_PORT).send(SELECT, bounds()));
    expect([kind, facts.unsettled]).toEqual(["connection", false]);
    expect(message).toContain("Check Host, Port and the network path.");
  });

  test("a connection closed without an answer blames the length only of a long statement", async () => {
    const port = await writing("");
    const short = await failure(clientOf(port).send(SELECT, bounds()));
    expect(short).toMatchObject({ kind: "connection", facts: { unsettled: true } });
    const long = await failure(clientOf(port).send({ route: "exec", sql: "x".repeat(32_000) }, bounds()));
    expect(long).toMatchObject({ kind: "query", facts: { unsettled: true } });
    expect(long.message).toContain("http.request.header.buffer.size");
  });

  test("an answer with two heads is the statement's, and that of another route is the address's", async () => {
    const port = await writing("HTTP/1.1 200 OK\r\nServer: questDB/1.0\r\nHTTP/1.1 400 Bad request\r\n\r\n", true);
    const client = clientOf(port);
    const broken = await failure(client.send(SELECT, bounds()));
    expect(broken).toMatchObject({ kind: "query" });
    expect(broken.message).toStartWith("The server's answer could not be read.");
    expect(await failure(client.send({ route: "settings" }, bounds()))).toMatchObject({ kind: "connection" });
  });

  test("an answer that changes the protocol is refused, and an address nobody answers at is told as one", async () => {
    const port = await writing("HTTP/1.1 101 Switching Protocols\r\n\r\n", true);
    const switched = await failure(clientOf(port).send(SELECT, bounds()));
    expect(switched).toMatchObject({ kind: "connection" });
    expect(switched.message).toStartWith("The server switched the connection to another protocol");
    const options = readConnectionOptions({ connection: { host: "db.test", port: 9_000 } as never });
    // A name whose address never comes, so the time ends while the connection is still to be made.
    const client = createClient(options, { lookup: () => () => undefined } as never);
    closes.push(() => client.close());
    const { kind, message, facts } = await failure(client.send(SELECT, bounds(80)));
    expect([kind, facts.unsettled, message]).toEqual([
      "connection",
      undefined,
      "No answer from db.test:9000. Check Host, Port and the network path.",
    ]);
  });

  test("a refusal of the editor's statement is read within the bound of an answer", async () => {
    const server = await serving({ "exec SELECT 1": { status: 400, body: "x".repeat(17 * 1_048_576) } });
    const signal = new AbortController().signal;
    const sent = clientOf(server.port).sendForParts(SELECT, { signal, signalUntilSent: signal, timeoutMs: 5_000 });
    expect(await failure(sent)).toMatchObject({ kind: "byte-budget-refusal" });
  });

  test("a reason that ends in a bracket is a sentence before the next one", async () => {
    const port = await writing(`HTTP/1.1 200 OK\r\n${`x: ${"y".repeat(8_000)}\r\n`.repeat(20)}\r\n`, true);
    const { message } = await failure(clientOf(port).send({ route: "settings" }, bounds()));
    expect(message).toMatch(/\)\. Check Host, Port and the network path\.$/);
  });

  test("an answer in parts that breaks off is worded by the client, and another error is not", async () => {
    const port = await writing('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"query"');
    const client = clientOf(port);
    const signal = new AbortController().signal;
    const answer = await client.sendForParts(SELECT, { signal, signalUntilSent: signal, timeoutMs: 5_000 });
    const read = async (): Promise<void> => {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      while ((await answer.read()) !== null);
    };
    const error = await read().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(client.worded(error, SELECT, 0)).toMatchObject({ kind: "connection" });
    const defect = new TypeError("a defect");
    expect(client.worded(defect, SELECT, 0)).toBe(defect);
  });
});

test("a stop has sockets of its own, so it goes out while every other is taken", async () => {
  const server = await serving({ "exec wait": () => undefined });
  const client = clientOf(server.port);
  const waiting = Array.from({ length: 8 }, () => failure(client.send({ route: "exec", sql: "wait" }, bounds())));
  await client.sendStop(SELECT, bounds(2_000));
  expect(server.requests.filter(({ sql }) => sql === "wait")).toHaveLength(6);
  client.close();
  await Promise.all(waiting);
  await pause(50);
  // Those of the stops are closed with the others.
  expect(server.sockets).toEqual({ dialled: 7, open: 0 });
});
