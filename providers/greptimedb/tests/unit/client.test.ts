/** The client over a real socket: what a request looks like on the wire, and what each way to fail is told as. */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { GreptimedbError } from "../../src/errors";
import { TransportFailure } from "../../src/transport-failures";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { affected, errorAnswer, fakeServer, type FakeServer, type Handler, records } from "../helpers/fake-server";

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

const SELECT = { sql: "SELECT 1" };
const bounds = (timeoutMs = 5_000) => ({ signal: new AbortController().signal, timeoutMs });

async function failure(work: Promise<unknown>): Promise<GreptimedbError> {
  return work.then(
    () => {
      throw new Error("nothing was refused");
    },
    (error: unknown) => error as GreptimedbError,
  );
}

const NOT_GREPTIMEDB = "The answer is not one of GreptimeDB. Check Host and Port.";

describe("a request", () => {
  test("is one POST with the statement in its body, its database and the sign-in, and no trace of a web page", async () => {
    const server = await serving({ "*": affected(0) });
    const sql = "SELECT 'a+b&c=d#e%20f ü \u{1f600}\n' -- x\t;";
    await clientOf(server.port, { ...SIGN_IN, database: "greptime-a@b#c.d" }).send({ sql, limit: 7 }, bounds());
    const [{ method, address, path, params, body, headers, sql: read }] = server.requests as [
      (typeof server.requests)[number],
    ];
    expect([method, path, read]).toEqual(["POST", "/v1/sql", sql]);
    expect(params).toEqual({ db: "greptime-a@b#c.d", format: "greptimedb_v1", limit: "7" });
    expect(address).not.toContain("SELECT");
    expect(body).toStartWith("sql=SELECT+%27a%2Bb%26c%3Dd%23e%2520f+%C3%BC+%F0%9F%98%80%0A%27");
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(body)),
      "user-agent": "LibreDB-Studio",
    });
    expect(Object.keys(headers).filter((name) => /^(?:origin$|sec-|x-greptime)/.test(name))).toEqual([]);
  });

  test("asks for the database public, for every row and without a sign-in where none is stated", async () => {
    const server = await serving({});
    await clientOf(server.port, {}).send(SELECT, bounds());
    expect(server.requests[0]?.params).toEqual({ db: "public", format: "greptimedb_v1" });
    expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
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
  test("whose words are too long for the header the server repeats them in is not blamed on the network", async () => {
    const error = `Table not found: ${"t".repeat(20_000)}`;
    const headers = { "x-greptime-err-code": "4001", "x-greptime-err-msg": `error: ${error}` };
    const server = await fakeServer({ [SELECT.sql]: { ...errorAnswer(400, 4001, error), headers } });
    const expected = {
      kind: "query",
      message: "The server answered with an error that is too long to be read here. Shorten the statement.",
      facts: { unsettled: true },
    };
    const client = clientOf(server.port);
    expect(await failure(client.send(SELECT, bounds()))).toMatchObject(expected);
    expect(await failure(client.sendForParts(SELECT, new AbortController().signal))).toMatchObject(expected);
    await server.close();
  });

  test.each([
    ["an error with a status", errorAnswer(400, 3000, "It failed"), "query", "It failed."],
    ["an error in a 200", errorAnswer(200, 3000, "It failed"), "query", "It failed."],
    ["no JSON", { body: "<html>" }, "connection", NOT_GREPTIMEDB],
    ["nothing", { body: "" }, "connection", NOT_GREPTIMEDB],
    ["a list", { body: [] }, "connection", NOT_GREPTIMEDB],
    ["another object", { body: { ok: true } }, "connection", NOT_GREPTIMEDB],
    ["two outputs", { body: { output: [{ affectedrows: 0 }, { affectedrows: 0 }] } }, "connection", NOT_GREPTIMEDB],
    ["a 404 of another server", { status: 404, body: "" }, "connection", NOT_GREPTIMEDB],
    ["a 408 without a word", { status: 408, body: "" }, "timeout", "The server ended the statement at its own"],
    ["a 413 without a word", { status: 413, body: "" }, "query", "The server takes no request of this size."],
    [
      "a redirect",
      { status: 302, headers: { location: "http://127.0.0.1:1/" } },
      "connection",
      "The server answered with a redirect, which is not followed",
    ],
    [
      "an answer with the sign-in in it",
      { body: { ...records(["a String"], [[BASIC]]) } },
      "connection",
      "The server's answer repeats",
    ],
    ["an answer too large", { body: `{"x":"${"x".repeat(17 * 1_048_576)}"}` }, "byte-budget-refusal", "larger than 16"],
    ["an answer of too many parts", { body: `[${"0,".repeat(2_000_001)}0]` }, "byte-budget-refusal", "2,000,000"],
    ["an answer nested deep", { body: `${"[".repeat(600)}${"]".repeat(600)}` }, "byte-budget-refusal", "512 levels"],
  ] as const)("%s", async (_name, answer, kind, sentence) => {
    const server = await serving({ "SELECT 1": answer });
    const found = await failure(clientOf(server.port).send(SELECT, bounds()));
    expect(found).toMatchObject({ kind });
    expect(found.message).toContain(sentence);
    expect(found.message).not.toContain(PASSWORD);
    expect(server.requests).toHaveLength(1);
  });

  test("a server that does not answer in time, and a cancel", async () => {
    const server = await serving({ "SELECT 1": () => undefined });
    const client = clientOf(server.port);
    expect(await failure(client.send(SELECT, bounds(80)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
      facts: { unsettled: true },
    });
    const controller = new AbortController();
    const waiting = failure(client.send(SELECT, { signal: controller.signal, timeoutMs: 5_000 }));
    setTimeout(() => controller.abort(), 60);
    expect(await waiting).toMatchObject({ kind: "cancelled", facts: { unsettled: true, neverSent: false } });
  });

  test("a request stopped before it was written says so", async () => {
    const server = await serving({});
    const stopped = await failure(clientOf(server.port).sendForParts(SELECT, AbortSignal.abort()));
    expect(stopped).toMatchObject({ kind: "cancelled", facts: { neverSent: true } });
    expect(server.requests).toEqual([]);
  });

  test("a closed client says so, and nobody at the port is no statement's doubt", async () => {
    const server = await serving({ "SELECT 1": () => undefined });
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

  test("a connection closed before, in and behind the head of an answer leaves the statement open", async () => {
    for (const bytes of ["", "HTTP/1.1 200", "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const cut = await failure(clientOf(await writing(bytes)).send(SELECT, bounds()));
      expect(cut).toMatchObject({ kind: "connection", facts: { unsettled: true } });
    }
  });

  test("an answer that changes the protocol is refused, and an address nobody answers at is told as one", async () => {
    const port = await writing("HTTP/1.1 101 Switching Protocols\r\n\r\n", true);
    const switched = await failure(clientOf(port).send(SELECT, bounds()));
    expect(switched).toMatchObject({ kind: "connection", facts: { unsettled: true } });
    expect(switched.message).toStartWith("The server switched the connection to another protocol");
    const options = readConnectionOptions({ connection: { host: "db.test", port: 4_000 } as never });
    // A name whose address never comes, so the time ends while the connection is still to be made.
    const client = createClient(options, { lookup: () => () => undefined } as never);
    closes.push(() => client.close());
    const { kind, message, facts } = await failure(client.send(SELECT, bounds(80)));
    expect([kind, facts.unsettled, message]).toEqual([
      "connection",
      undefined,
      "No answer from db.test:4000. Check Host, Port and the network path.",
    ]);
  });

  test("a refusal of the editor's statement is read within the bound of an answer", async () => {
    const server = await serving({ "SELECT 1": { status: 400, body: "x".repeat(17 * 1_048_576) } });
    const sent = clientOf(server.port).sendForParts(SELECT, new AbortController().signal);
    expect(await failure(sent)).toMatchObject({ kind: "byte-budget-refusal" });
  });

  test("an answer in parts that breaks off is worded by the client, and another error is not", async () => {
    const port = await writing('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"output"');
    const client = clientOf(port);
    const answer = await client.sendForParts(SELECT, new AbortController().signal);
    const read = async (): Promise<void> => {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      while ((await answer.read()) !== null);
    };
    const error = await read().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(client.worded(error)).toMatchObject({ kind: "connection", facts: { unsettled: true } });
    const defect = new TypeError("a defect");
    expect(client.worded(defect)).toBe(defect);
  });
});

test.each<[string | undefined, boolean]>([
  ["DEPTH_ZERO_SELF_SIGNED_CERT", false],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", false],
  ["CERT_HAS_EXPIRED", false],
  ["ERR_TLS_CERT_ALTNAME_INVALID", false],
  ["ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC", true],
  ["ERR_SSL_BAD_RECORD_TYPE", true],
  ["ERR_SSL_WRONG_VERSION_NUMBER", true],
  ["EPROTO", true],
  [undefined, true],
])("TLS that ends with %s leaves open whether the request arrived: %p", (code, unsettled) => {
  const error = clientOf(REFUSED_LOOPBACK_PORT).worded(new TransportFailure("tls", "The TLS connection failed", code));
  expect(error).toMatchObject({ kind: "connection", facts: { unsettled } });
});

test("the transport's own words are looked through for the password", () => {
  const client = clientOf(REFUSED_LOOPBACK_PORT);
  for (const secret of [PASSWORD, BASIC]) {
    const error = client.worded(new TransportFailure("tls", `The TLS connection failed ${secret}`)) as Error;
    expect(error.message).not.toContain(secret);
  }
});

test("at most six requests are out at once, and a close ends those that wait too", async () => {
  const server = await serving({ wait: () => undefined });
  const client = clientOf(server.port);
  const waiting = Array.from({ length: 9 }, () => failure(client.send({ sql: "wait" }, bounds())));
  await pause(150);
  expect(server.requests).toHaveLength(6);
  client.close();
  expect((await Promise.all(waiting)).map(({ kind }) => kind)).toEqual(Array.from({ length: 9 }, () => "connection"));
  await pause(50);
  expect(server.sockets).toEqual({ dialled: 6, open: 0 });
});
