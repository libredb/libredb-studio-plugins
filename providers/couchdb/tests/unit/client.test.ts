/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { CouchdbError } from "../../src/errors";
import type { CouchRequest } from "../../src/routes";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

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
const READ: CouchRequest = { route: "database", db: "shop" };
const READS = "GET /shop";
const WRITE: CouchRequest = { route: "write", db: "shop", body: '{"docs":[{"_id":"a"}]}' };
const WRITES = "POST /shop/_bulk_docs";
const MAY_HAVE_RUN = "The write may have been carried out. Read the documents before you send it again.";

const SWITCHED = "The server switched the connection to another protocol";

async function refusal(work: Promise<unknown>): Promise<CouchdbError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CouchdbError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request carries the sign-in and its JSON, and its answer is the parsed one", async () => {
  const { client, server } = await clientOf({
    [READS]: { body: '{"n":9007199254740993,"e":"\u20ac"}' },
    [WRITES]: { status: 201, body: [] },
  });
  const read = await client.send(READ, bounds());
  expect(JSON.stringify(read.body)).toBe('{"n":9007199254740993,"e":"\u20ac"}');
  expect(read).toMatchObject({ status: 200, bytes: 32, cut: false });
  expect(await client.send(WRITE, bounds())).toEqual({ status: 201, body: [], bytes: 2, cut: false });
  const [get, post] = server.requests;
  expect(get?.headers).toMatchObject({
    authorization: `Basic ${BASIC}`,
    accept: "application/json",
    "user-agent": "LibreDB-Studio",
  });
  expect([post?.text, post?.headers["content-type"]]).toEqual([WRITE.body, "application/json"]);
});

test("a connection without a user sends no sign-in", async () => {
  const { client, server } = await clientOf({ [READS]: { body: {} } }, { user: "", password: "" });
  await client.send(READ, bounds());
  expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
});

test("a node in maintenance mode answers another status with an answer all the same", async () => {
  const maintenance = { status: 404, body: { status: "maintenance_mode" } };
  const { client } = await clientOf({ "GET /_up": maintenance, [READS]: maintenance });
  expect(await client.send({ route: "up" }, bounds())).toMatchObject(maintenance);
  expect((await refusal(client.send(READ, bounds()))).status).toBe(404);
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "The answer is not one of CouchDB."],
    ["a text", { body: '"text"' }, "The answer is not one of CouchDB."],
    ["null", { body: "null" }, "The answer is not one of CouchDB."],
    ["without an end", { body: "[".repeat(300) }, "The answer is not one of CouchDB."],
    ["a refusal of no JSON", { status: 400, body: "[".repeat(300) }, "The server answered HTTP 400."],
    ["another success", { status: 206, body: {} }, "The server answered HTTP 206."],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, SWITCHED],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, ""],
  ])("%s", async (_what, answer, sentence) => {
    const { client } = await clientOf({ [READS]: answer, [WRITES]: answer });
    const read = await refusal(client.send(READ, bounds()));
    expect(read.kind).toBe("connection");
    expect(read.message).toStartWith(sentence);
    const write = await refusal(client.send(WRITE, bounds()));
    expect(write.message).toEndWith(MAY_HAVE_RUN);
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ [READS]: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf({
      [READS]: { status: 302, headers: { location: `http://127.0.0.1:${other.port}/shop` } },
    });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toBe(
      "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.",
    );
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });

  test("one that repeats the sign-in is not shown", async () => {
    const { client } = await clientOf({ [READS]: { body: { deep: [`Basic ${BASIC}`] } } });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.message).toStartWith("The server's answer repeats the Authorization header");
    expect(refused.message).not.toContain(BASIC);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time, with what else there is to say", async () => {
    const { client } = await clientOf({ [READS]: stall, [WRITES]: stall });
    const read = await refusal(client.send({ ...READ, late: "Run it again." }, bounds(50)));
    expect(read).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second. Run it again.",
    });
    const write = await refusal(client.send(WRITE, bounds(50)));
    expect(write.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
  });

  test("before it was sent, which no write is said to have survived", async () => {
    const { client, server } = await clientOf({ [WRITES]: { status: 201, body: [] } });
    expect((await refusal(client.send(WRITE, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(WRITE, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      [READS]: { body: {} },
      [WRITES]: () => {
        stop.abort();
        return undefined;
      },
    });
    const cancelled = await refusal(client.send(WRITE, bounds(5_000, stop.signal)));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: `The request was cancelled. ${MAY_HAVE_RUN}` });
    expect((await client.send(READ, bounds())).body).toEqual({});
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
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
    const { client, server } = await clientOf({ [WRITES]: errorAnswer(500, "error", "broken") });
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe(`error: broken. ${MAY_HAVE_RUN}`);
    server.answers.set(WRITES, errorAnswer(400, "bad_request", "Document must be a JSON object"));
    expect((await refusal(client.send(WRITE, bounds()))).message).toBe("bad_request: Document must be a JSON object.");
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
  expect(refused.message).toEndWith("Check Host, Port and the network path.");
  for (const secret of [PASSWORD, BASIC]) expect(refused.stack).not.toContain(secret);
});
