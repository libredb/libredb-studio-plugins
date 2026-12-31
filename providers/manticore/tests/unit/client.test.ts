/** The client over a real socket: what a request looks like on the wire, and what each way to fail is told as. */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { ManticoreError } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, fakeServer, type FakeServer, type Handler, set, table, written } from "../helpers/fake-server";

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

const SELECT = "SELECT 1";
const bounds = (timeoutMs = 5_000) => ({ signal: new AbortController().signal, timeoutMs, most: "list" }) as const;

async function failure(work: Promise<unknown>): Promise<ManticoreError> {
  return work.then(
    () => {
      throw new Error("nothing was refused");
    },
    (error: unknown) => error as ManticoreError,
  );
}

describe("a request", () => {
  test("is one form with the statement in it and the sign-in beside it, and no trace of a web page", async () => {
    const server = await serving({ "*": written(2) });
    const sql = "SELECT 'a+b&c=d#e%20f ü \u{1f600}\n'";
    const { sets, bytes } = await clientOf(server.port).send(sql, bounds());
    expect(sets).toEqual([{ columns: undefined, rows: [], leftOut: 0, total: 2, warning: "" }]);
    expect(bytes).toBe(37);
    const [{ method, address, body, headers, sql: sent }] = server.requests as [(typeof server.requests)[number]];
    expect([method, address, sent]).toEqual(["POST", "/sql?mode=raw", sql]);
    expect(body).toStartWith("query=SELECT+%27a%2Bb%26c%3Dd%23e%2520f+");
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "LibreDB-Studio",
    });
    expect(Object.keys(headers)).not.toContain("origin");
    expect(Object.keys(headers).filter((name) => name.startsWith("sec-"))).toEqual([]);
  });

  test("holds no sign-in where there is none, and in the one that asks whether it is needed", async () => {
    const server = await serving({
      [SELECT]: written(),
      locked: errorAnswer("Authorization header field missed", 401),
    });
    await clientOf(server.port, {}).send(SELECT, bounds());
    const client = clientOf(server.port);
    expect(await client.answersWithoutSignIn(SELECT, bounds())).toBe(true);
    expect(await client.answersWithoutSignIn("locked", bounds())).toBe(false);
    expect((await failure(client.answersWithoutSignIn("nope", bounds()))).kind).toBe("query");
    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("is not sent once its time is over, nor with the name of an internal table, by whichever way", async () => {
    const server = await serving({ "*": written() });
    const client = clientOf(server.port);
    for (const timeoutMs of [0, -5]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(client.send(SELECT, bounds(timeoutMs)))).toMatchObject({
        kind: "timeout",
        message: "No time was left to send the request.",
        facts: { neverSent: true },
      });
    }
    const line = client.line();
    for (const send of [client.send, client.sendStop, line.send, client.answersWithoutSignIn]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(send("DESC `t`.`@name`", bounds()))).toMatchObject({ kind: "refused-before-send" });
    }
    expect(server.requests).toEqual([]);
  });
});

describe("a failure", () => {
  test.each([
    ["an error with a status", errorAnswer("It failed"), "query", "It failed."],
    ["an error in a 200", errorAnswer("It failed", 200), "query", "It failed."],
    ["an answer with another status", { ...written(), status: 502 }, "connection", "did not answer as Manticore does"],
    [
      "no JSON",
      { body: "<html>" },
      "connection",
      "This address did not answer as Manticore does. Check Host and Port.",
    ],
    [
      "a redirect",
      { status: 302, headers: { location: "http://127.0.0.1:1/" } },
      "connection",
      "The server answered with a redirect, which is not followed",
    ],
    ["an answer with the sign-in in it", table(["a"], [[BASIC]]), "connection", "The server's answer repeats"],
    ["an answer too large", { body: `[${"x".repeat(9 * 1_048_576)}` }, "byte-budget-refusal", "larger than 8 MiB"],
  ] as const)("%s", async (_name, answer, kind, sentence) => {
    const server = await serving({ [SELECT]: answer });
    const found = await failure(clientOf(server.port).send(SELECT, bounds()));
    expect(found).toMatchObject({ kind });
    expect(found.message).toContain(sentence);
    expect(found.message).not.toContain(PASSWORD);
    expect(server.requests).toHaveLength(1);
  });

  test("a bound is the one of what was asked", async () => {
    const server = await serving({
      [SELECT]: table(["a"], [["x".repeat(9 * 1_048_576)]]),
      [`${SELECT} `]: { body: "x".repeat(70_000) },
    });
    const client = clientOf(server.port);
    expect((await client.send(SELECT, { ...bounds(), most: "rows" })).sets).toHaveLength(1);
    const { message } = await failure(client.send(`${SELECT} `, { ...bounds(), most: "value" }));
    expect(message).toBe(
      "The server answered with more than one value, so this is no answer of Manticore's. Check Host and Port.",
    );
  });

  test("a server that does not answer in time, and a cancel", async () => {
    const server = await serving({ [SELECT]: () => undefined });
    const client = clientOf(server.port);
    expect(await failure(client.send(SELECT, bounds(80)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
      facts: { unsettled: true },
    });
    const controller = new AbortController();
    const waiting = failure(client.send(SELECT, { ...bounds(), signal: controller.signal }));
    setTimeout(() => controller.abort(), 30);
    expect(await waiting).toMatchObject({ kind: "cancelled", facts: { unsettled: true, neverSent: false } });
  });

  test("a signal that ends a request until it is sent sends nothing where it is over already", async () => {
    const server = await serving({ [SELECT]: written() });
    const line = clientOf(server.port).line();
    await line.send(SELECT, bounds());
    const found = await failure(line.send(SELECT, { ...bounds(), signalUntilSent: AbortSignal.abort() }));
    expect(found).toMatchObject({ kind: "cancelled", facts: { neverSent: true } });
    expect(server.requests).toHaveLength(1);
  });

  test("a closed client says so, and nobody at the port is no statement's doubt", async () => {
    const server = await serving({ [SELECT]: () => undefined });
    const client = clientOf(server.port);
    const waiting = [failure(client.send(SELECT, bounds())), failure(client.line().send(SELECT, bounds()))];
    setTimeout(() => client.close(), 30);
    for (const each of await Promise.all(waiting)) {
      expect(each).toMatchObject({
        kind: "connection",
        message: "The connection was closed while the request was out.",
      });
    }
    expect((await failure(client.line().send(SELECT, bounds()))).kind).toBe("connection");
    const { kind, message, facts } = await failure(clientOf(REFUSED_LOOPBACK_PORT).send(SELECT, bounds()));
    expect([kind, facts.unsettled]).toEqual(["connection", false]);
    expect(message).toContain("Check Host, Port and the network path.");
  });

  test("a connection closed without an answer leaves it open what became of the statement", async () => {
    expect(await failure(clientOf(await writing("")).send(SELECT, bounds()))).toMatchObject({
      kind: "connection",
      facts: { unsettled: true },
    });
    const half = await writing('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n[{"total"');
    expect(await failure(clientOf(half).send(SELECT, bounds()))).toMatchObject({
      kind: "connection",
      facts: { unsettled: true },
    });
  });

  test("an answer that changes the protocol is refused, and an address nobody answers at is told as one", async () => {
    const port = await writing("HTTP/1.1 101 Switching Protocols\r\n\r\n", true);
    const switched = await failure(clientOf(port).send(SELECT, bounds()));
    expect(switched).toMatchObject({ kind: "connection" });
    expect(switched.message).toStartWith("The server switched the connection to another protocol");
    const options = readConnectionOptions({ connection: { host: "db.test", port: 9_308 } as never });
    // A name whose address never comes, so the time ends while the connection is still to be made.
    const client = createClient(options, { lookup: () => () => undefined } as never);
    closes.push(() => client.close());
    const { kind, message, facts } = await failure(client.send(SELECT, bounds(80)));
    expect([kind, facts.unsettled, message]).toEqual([
      "connection",
      undefined,
      "No answer from db.test:9308. Check Host, Port and the network path.",
    ]);
  });
});

test("a line has one connection of its own, and a stop goes out while every other socket is taken", async () => {
  const server = await serving({ wait: () => undefined, [SELECT]: { body: `[${set(["a"])}]` } });
  const client = clientOf(server.port);
  const [first, second] = [client.line(), client.line()];
  await first.send(SELECT, bounds());
  await second.send(SELECT, bounds());
  await first.send(SELECT, bounds());
  const [one, two, three] = server.requests.map(({ connection }) => connection);
  expect([one === three, one === two]).toEqual([true, false]);
  first.close();
  const waiting = Array.from({ length: 8 }, () => failure(client.send("wait", bounds())));
  await client.sendStop(SELECT, bounds(2_000));
  expect(server.requests.filter(({ sql }) => sql === "wait")).toHaveLength(4);
  client.close();
  await Promise.all(waiting);
  await pause(50);
  expect(server.sockets).toEqual({ dialled: 7, open: 0 });
});
