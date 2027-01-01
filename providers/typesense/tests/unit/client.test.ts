/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { TypesenseError } from "../../src/errors";
import type { TypesenseRequest } from "../../src/routes";
import { KEY, SIGN_IN } from "../helpers/credentials";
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
const READ: TypesenseRequest = { route: "collection", name: "books" };
const READS = "GET /collections/books";
const SEARCH: TypesenseRequest = { route: "search", name: "books", body: '{"searches":[{"q":1.10}]}' };
const SEARCHES = "POST /multi_search";

async function refusal(work: Promise<unknown>): Promise<TypesenseError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof TypesenseError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request carries the key and its JSON, and its answer is the parsed one", async () => {
  const { client, server } = await clientOf({
    [READS]: { body: '{"n":9007199254740993,"e":"\u20ac"}' },
    [SEARCHES]: { body: { results: [{ found: 0 }] } },
  });
  const read = await client.send(READ, bounds());
  expect(JSON.stringify(read.body)).toBe('{"n":9007199254740993,"e":"\u20ac"}');
  expect(read).toMatchObject({ bytes: 32, weight: 32 + 2 * 64 });
  expect((await client.send(SEARCH, bounds())).body).toEqual({ results: [{ found: 0 }] });
  expect(server.asked()).toEqual([READS, SEARCHES]);
  for (const { headers } of server.requests) {
    expect(headers).toMatchObject({
      "x-typesense-api-key": KEY,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
    });
  }
  expect(server.requests[1]?.text).toBe('{"searches":[{"q":1.10}]}');
});

test("a connection without a key signs in with nothing", async () => {
  const { client, server } = await clientOf({ [READS]: { body: {} } }, { password: "" });
  await client.send(READ, bounds());
  expect(server.requests[0]?.headers).not.toHaveProperty("x-typesense-api-key");
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "The server's answer is not one of Typesense."],
    ["without an end", { body: "[".repeat(100) }, "The server's answer is not one of Typesense."],
    ["a text alone", { body: '"ok"' }, "The server's answer is not one of Typesense."],
    ["a refusal of no JSON", { status: 400, body: "[" }, "The server answered HTTP 400 without a word of Typesense."],
    ["another success", { status: 206, body: {} }, "The server answered HTTP 206 without a word of Typesense."],
    [
      "a switch of protocols",
      { status: 101, headers: { connection: "x" } },
      "The server switched the connection to another protocol",
    ],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, ""],
  ])("%s", async (_what, answer, sentence) => {
    const { client, server } = await clientOf({ [READS]: answer });
    const { kind, message } = await refusal(client.send(READ, bounds()));
    expect(kind).toBe("connection");
    expect(message).toStartWith(sentence);
    expect(server.requests).toHaveLength(1);
  });

  test("a redirect is not followed, and the key goes nowhere else", async () => {
    const other = await fakeServer({ [READS]: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf({
      [READS]: { status: 308, headers: { location: `http://127.0.0.1:${other.port}/` } },
    });
    const refused = await refusal(client.send(READ, bounds()));
    expect([refused.kind, refused.message]).toEqual([
      "connection",
      "The server answered with a redirect, which is not followed, so the API key goes nowhere else. Enter the final address as Host and Port.",
    ]);
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("the refusal of a search inside an answer", () => {
  test("is one of the call, whichever of its searches it is", async () => {
    const results = [
      { found: 1, hits: [] },
      { code: 404, error: "Could not find a field named `x` in the schema." },
    ];
    const { client, server } = await clientOf({ [SEARCHES]: { body: { results } }, [READS]: { body: { results } } });
    expect(await refusal(client.send(SEARCH, bounds()))).toMatchObject({
      kind: "query",
      message: "Could not find a field named `x` in the schema.",
    });
    expect(server.requests).toHaveLength(1);
    // Only a search answers in that form.
    expect((await client.send(READ, bounds())).body).toEqual({ results });
  });
});

describe("an answer that holds the key", () => {
  const SENTENCE =
    "The server's answer repeats the API key this connection signs in with, so it is not shown. Where a document holds it, name the other fields in include_fields, or sign in with another key.";

  test.each<[string, string]>([
    ["as it is", JSON.stringify({ deep: [KEY] })],
    ["in base64", JSON.stringify({ deep: [Buffer.from(`user:${KEY}`).toString("base64")] })],
    ["in a text of JSON", JSON.stringify({ deep: JSON.stringify(JSON.stringify({ KEY })) })],
  ])("%s is not shown", async (_what, body) => {
    const { client } = await clientOf({ [READS]: { body } });
    expect((await refusal(client.send(READ, bounds()))).message).toBe(SENTENCE);
  });

  test("that ordinary documents may hold by chance hides none of them", async () => {
    const { client } = await clientOf({ [READS]: { body: ["red"] } }, { password: "red" });
    expect((await client.send(READ, bounds())).body).toEqual(["red"]);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time, which names the time of the call", async () => {
    const { client } = await clientOf({ [READS]: stall });
    expect(await refusal(client.send(READ, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    expect((await refusal(client.send(READ, { ...bounds(50), callMs: 30_000 }))).message).toBe(
      "The server did not answer within 30 seconds.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf({ [READS]: { body: {} } });
    expect((await refusal(client.send(READ, bounds(0)))).message).toBe("No time was left to send the request.");
    expect((await refusal(client.send(READ, { ...bounds(-5), callMs: 60_000 }))).message).toBe(
      "The server did not answer within 60 seconds.",
    );
    expect(await refusal(client.send(READ, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusal(client.send(READ, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      [SEARCHES]: () => {
        stop.abort();
        return undefined;
      },
      [READS]: { body: {} },
    });
    expect(await refusal(client.send(SEARCH, bounds(5_000, stop.signal)))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled. The server may still work on it for the time of the search.",
    });
    expect((await client.send(READ, bounds())).body).toEqual({});
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by the close of the connection", async () => {
    const { client, server } = await clientOf({ [READS]: stall });
    const read = refusal(client.send(READ, bounds()));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server has the request.
    while (server.requests.length === 0) await Bun.sleep(1);
    client.close();
    expect(await read).toMatchObject({
      kind: "connection",
      message: "The connection was closed before the server answered.",
    });
  });

  test("by a server that breaks off, and is not sent again", async () => {
    const { client, server } = await clientOf({
      [SEARCHES]: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    expect((await refusal(client.send(SEARCH, bounds()))).kind).toBe("connection");
    expect(server.requests).toHaveLength(1);
  });
});

test("four requests are out at once, and a further one waits inside its own time", async () => {
  const { client, server } = await clientOf({ [READS]: () => undefined });
  const reads = Array.from({ length: 4 }, () => refusal(client.send(READ, bounds())));
  // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all four.
  while (server.requests.length < 4) await Bun.sleep(1);
  expect((await refusal(client.send(READ, bounds(50)))).kind).toBe("timeout");
  client.close();
  expect((await Promise.all(reads)).map(({ kind }) => kind)).toEqual(Array(4).fill("connection"));
  expect(server.requests).toHaveLength(4);
});

test("an answer over its bound is not read to its end, and one of too many values is not parsed", async () => {
  const { client, server } = await clientOf({ [READS]: { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` } });
  expect(await refusal(client.send({ ...READ, remedy: "Ask for less." }, bounds()))).toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answer is larger than 32 MiB, the most one request may take. Ask for less.",
  });
  server.answers.set(READS, { body: `{"a":"${"x".repeat(1_048_576)}"}` });
  expect((await refusal(client.send({ ...READ, maxMib: 1 }, bounds()))).message).toBe(
    "The answer is larger than 1 MiB, the most one request may take.",
  );
  server.answers.set(READS, { body: `[${"0,".repeat(1_000_000)}0]` });
  expect((await refusal(client.send({ ...READ, remedy: "Ask for less." }, bounds()))).message).toBe(
    "The answer holds more than 1,000,000 values, the most one request may take. Ask for less.",
  );
  server.answers.set(READS, { body: `${"[".repeat(129)}${"]".repeat(129)}` });
  expect((await refusal(client.send(READ, bounds()))).message).toBe(
    "The answer nests deeper than 128 levels, the most one request may take.",
  );
});

test("a key that the transport's own sentence repeats is withheld", async () => {
  const password = "word-of-the-user";
  const { client } = await clientOf(
    { [READS]: { headers: { "content-encoding": password }, body: "x" } },
    { password },
  );
  const refused = await refusal(client.send(READ, bounds()));
  expect(refused.message).toContain("withheld");
  expect(refused.message).not.toContain(password);
});

test("a failure of the network holds no key", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(READ, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("(ECONNREFUSED). Check Host, Port, SSL / TLS and the network path.");
  for (const secret of [KEY, encodeURIComponent(KEY)]) expect(refused.stack).not.toContain(secret);
});

test("a refusal that repeats the key quotes none of it", async () => {
  const { client } = await clientOf({ [READS]: errorAnswer(400, `sent ${KEY}`) });
  const refused = await refusal(client.send(READ, bounds()));
  expect(refused.message).not.toContain(KEY);
  expect(client.shows("30.2")).toBe("30.2");
  expect(client.shows(`x ${KEY}`)).toContain("withheld");
});
