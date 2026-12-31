/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { ChromadbError } from "../../src/errors";
import type { ChromaRequest } from "../../src/routes";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  COLLECTION,
  DATABASE,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  ID,
} from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a client is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function clientOf(
  answers: Record<string, Handler>,
  connection: Record<string, string> = {},
): Promise<{ client: Client; server: FakeServer }> {
  const server = await fakeServer(answers);
  const fields = { host: "127.0.0.1", port: server.port, ...SIGN_IN, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });
const READ: ChromaRequest = { route: "database", database: "default_database" };
const READS = `GET ${DATABASE}`;
const WRITE: ChromaRequest = { route: "add", database: "default_database", id: ID, body: '{"ids":["a"]}' };
const WRITES = `POST ${COLLECTION}/add`;
const MAY_HAVE_RUN = "The write may have been carried out. Read the records before you send it again.";

const SWITCHED = "The server switched the connection to another protocol";

async function refusal(work: Promise<unknown>): Promise<ChromadbError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ChromadbError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request carries the sign-in and its JSON, and its answer is the parsed one", async () => {
  const { client, server } = await clientOf({
    [READS]: { body: '{"n":9007199254740993,"e":"\u20ac"}' },
    [WRITES]: { status: 201, body: [] },
  });
  const read = await client.send(READ, bounds());
  expect(JSON.stringify(read.body)).toBe('{"n":9007199254740993,"e":"\u20ac"}');
  expect(read).toMatchObject({ status: 200, bytes: 32, weight: 32 + 2 * 64 });
  expect(await client.send(WRITE, bounds())).toEqual({ status: 201, body: [], bytes: 2, weight: 66 });
  const [get, post] = server.requests;
  expect(get?.headers).toMatchObject({
    authorization: `Basic ${BASIC}`,
    accept: "application/json",
    "user-agent": "LibreDB-Studio",
  });
  expect([post?.text, post?.headers["content-type"]]).toEqual([WRITE.body, "application/json"]);
});

test("a key alone goes in the header Chroma names, and a connection without either sends none", async () => {
  const key = await clientOf({ [READS]: { body: {} } }, { user: "" });
  await key.client.send(READ, bounds());
  expect(key.server.requests[0]?.headers).toMatchObject({ "x-chroma-token": PASSWORD });
  expect(key.server.requests[0]?.headers).not.toHaveProperty("authorization");
  const none = await clientOf({ [READS]: { body: {} } }, { user: "", password: "" });
  await none.client.send(READ, bounds());
  expect(none.server.requests[0]?.headers).not.toHaveProperty("authorization");
  expect(none.server.requests[0]?.headers).not.toHaveProperty("x-chroma-token");
});

test("a server that is not ready answers another status with an answer all the same", async () => {
  const busy = { status: 503, body: { is_executor_ready: false } };
  const { client } = await clientOf({ "GET /api/v2/healthcheck": busy, [READS]: busy });
  expect(await client.send({ route: "healthcheck" }, bounds())).toMatchObject(busy);
  expect((await refusal(client.send(READ, bounds()))).status).toBe(503);
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "The answer is not one of Chroma."],
    ["without an end", { body: "[".repeat(300) }, "The answer is not one of Chroma."],
    [
      "a refusal of no JSON",
      { status: 400, body: "[".repeat(300) },
      "The server answered HTTP 400 without a word of Chroma.",
    ],
    ["another success", { status: 206, body: {} }, "The server answered HTTP 206 without a word of Chroma."],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, SWITCHED],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, ""],
  ])("%s", async (_what, answer, sentence) => {
    const { client } = await clientOf({ [READS]: answer, [WRITES]: answer });
    const read = await refusal(client.send(READ, bounds()));
    expect(read.kind).toBe("connection");
    expect(read.message).toStartWith(sentence);
    const write = await refusal(client.send(WRITE, bounds()));
    // A request that was refused was not carried out; every other answer leaves it open.
    if ("status" in answer && answer.status === 400) expect(write.message).not.toContain(MAY_HAVE_RUN);
    else expect(write.message).toEndWith(MAY_HAVE_RUN);
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ [READS]: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf({
      [READS]: { status: 302, headers: { location: `http://127.0.0.1:${other.port}${DATABASE}` } },
    });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toContain("redirect");
    expect(server.requests).toHaveLength(1);
    server.answers.set(WRITES, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } });
    const write = await refusal(client.send(WRITE, bounds()));
    expect(write.message).toBe(`${refused.message} ${MAY_HAVE_RUN}`);
    expect(server.requests).toHaveLength(2);
    expect(other.sockets.dialled).toBe(0);
  });

  test.each<[string, string]>([
    ["the Basic form", JSON.stringify({ deep: [`Basic ${BASIC}`] })],
    ["the password", JSON.stringify([PASSWORD])],
    ["the password with its slash escaped", JSON.stringify([PASSWORD]).replaceAll("/", "\\/")],
    ["the password in escapes", `["\\u0066${PASSWORD.slice(1)}"]`],
  ])("one that repeats %s is not shown", async (_what, body) => {
    const { client } = await clientOf({ [READS]: { body } });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.message).toBe(
      "The server's answer repeats the API key or the password this connection signs in with, so it is not shown.",
    );
  });

  test("a password that ordinary records may hold by chance hides none of them", async () => {
    const { client } = await clientOf({ [READS]: { body: ["red"] } }, { password: "red" });
    expect((await client.send(READ, bounds())).body).toEqual(["red"]);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ [READS]: stall, [WRITES]: stall });
    const read = await refusal(client.send(READ, bounds(50)));
    expect(read).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const write = await refusal(client.send(WRITE, bounds(50)));
    expect(write.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
  });

  test("before it was sent, which no write is said to have survived", async () => {
    const { client, server } = await clientOf({ [WRITES]: { status: 201, body: [] } });
    expect((await refusal(client.send(WRITE, bounds(0)))).message).toBe(
      "No time was left to send the request. Nothing was written.",
    );
    expect((await refusal(client.send(READ, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(READ, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    expect(await refusal(client.send(WRITE, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled. Nothing was written.",
    });
    client.close();
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("a read by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      [READS]: () => {
        stop.abort();
        return undefined;
      },
    });
    const cancelled = await refusal(client.send(READ, bounds(5_000, stop.signal)));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    server.answers.set(READS, { body: {} });
    expect((await client.send(READ, bounds())).body).toEqual({});
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("a write that was sent is told by its own answer, whatever is cancelled meanwhile", async () => {
    const stop = new AbortController();
    const { client } = await clientOf({
      [WRITES]: () => {
        stop.abort();
        return { status: 201, body: {} };
      },
    });
    expect((await client.send(WRITE, bounds(5_000, stop.signal))).status).toBe(201);
  });

  test("a write that waits for a socket is never sent once it was cancelled", async () => {
    const held: (() => void)[] = [];
    const { client, server } = await clientOf({
      [READS]: (_request, response) => {
        held.push(() => response.end("{}"));
        return undefined;
      },
      [WRITES]: { status: 201, body: {} },
    });
    const reads = Array.from({ length: 4 }, () => client.send(READ, bounds()));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all four.
    while (held.length < 4) await Bun.sleep(1);
    const stop = new AbortController();
    const waiting = refusal(client.send(WRITE, bounds(5_000, stop.signal)));
    const after = client.send(WRITE, bounds());
    stop.abort();
    expect(await waiting).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled. Nothing was written.",
    });
    for (const end of held) end();
    // The requests that were out and the one behind it are untouched.
    expect((await Promise.all(reads)).map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect((await after).status).toBe(201);
    expect(server.asked().filter((target) => target === WRITES)).toHaveLength(1);
  });

  test("a write that waits for a socket until its time is over is never sent, and is told so", async () => {
    const { client, server } = await clientOf({ [READS]: stall, [WRITES]: { status: 201, body: {} } });
    const reads = Array.from({ length: 4 }, () => client.send(READ, bounds()).catch(() => undefined));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all four.
    while (server.requests.length < 4) await Bun.sleep(1);
    expect(await refusal(client.send(WRITE, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "No time was left to send the request. Nothing was written.",
    });
    client.close();
    await Promise.all(reads);
    expect(server.asked()).not.toContain(WRITES);
  });

  test("by the close of the connection, which leaves a write that is out unsure", async () => {
    const { client, server } = await clientOf({ [WRITES]: stall });
    const write = refusal(client.send(WRITE, bounds()));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server has the write.
    while (server.requests.length === 0) await Bun.sleep(1);
    client.close();
    expect((await write).message).toBe(`The request was cancelled. ${MAY_HAVE_RUN}`);
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      [WRITES]: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    const refused = await refusal(client.send(WRITE, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(MAY_HAVE_RUN);
    expect(server.requests).toHaveLength(1);
  });

  test("a fault of the server leaves a write unsure, and a refusal does not", async () => {
    const { client, server } = await clientOf({ [WRITES]: errorAnswer(500, "InternalError", "broken") });
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe(`broken. ${MAY_HAVE_RUN}`);
    server.answers.set(WRITES, errorAnswer(400, "InvalidArgumentError", "Invalid where clause"));
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe("Invalid where clause.");
    expect(server.requests).toHaveLength(2);
  });
});

test("a request with a smaller bound of its own names that one", async () => {
  const { client } = await clientOf({ [READS]: { body: `{"a":"${"x".repeat(1_048_576)}"}` } });
  expect((await refusal(client.send({ ...READ, maxMib: 1 }, bounds()))).message).toStartWith(
    "The answer is larger than 1 MiB, the most one request may take.",
  );
});

test("an answer over 32 MiB is not read to its end, and one of too many values is not parsed", async () => {
  const { client, server } = await clientOf({ [READS]: { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` } });
  expect(await refusal(client.send({ ...READ, remedy: "Ask for less." }, bounds()))).toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answer is larger than 32 MiB, the most one request may take. Ask for less.",
  });
  server.answers.set(WRITES, { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` });
  expect((await refusal(client.send(WRITE, bounds()))).message).toBe(
    `The answer is larger than 32 MiB, the most one request may take. ${MAY_HAVE_RUN}`,
  );
  server.answers.set(READS, { body: `[${"0,".repeat(1_000_000)}0]` });
  expect((await refusal(client.send(READ, bounds()))).message).toBe(
    "The answer holds more than 1,000,000 values, the most one request may take.",
  );
});

test("a password that the transport's own sentence repeats is withheld", async () => {
  const password = "word-of-the-user";
  const { client } = await clientOf(
    { [READS]: { headers: { "content-encoding": password }, body: "x" } },
    { password },
  );
  const refused = await refusal(client.send(READ, bounds()));
  expect(refused.message).toContain("withheld");
  expect(refused.message).not.toContain(password);
});

test("a failure of the network holds no credential", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(READ, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("(ECONNREFUSED). Check Host, Port and the network path.");
  for (const secret of [PASSWORD, BASIC]) expect(refused.stack).not.toContain(secret);
});
