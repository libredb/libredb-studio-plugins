/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { MeilisearchError } from "../../src/errors";
import type { MeilisearchRequest } from "../../src/routes";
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
const READ: MeilisearchRequest = { route: "index", index: "movies" };
const READS = "GET /indexes/movies";
const ADD: MeilisearchRequest = { route: "add", index: "movies", body: '[{"id":1}]' };
const ADDS = "POST /indexes/movies/documents";
const UPDATE: MeilisearchRequest = { ...ADD, route: "update" };
const UPDATES = "PUT /indexes/movies/documents";
const BOTH = [
  ["an add", ADD, ADDS],
  ["an update", UPDATE, UPDATES],
] as const;
const TASK = { status: 202, body: { taskUid: 7 } };
const MAY_HAVE_RUN = "The write may have been carried out. Look at the tasks before you send it again.";

async function refusal(work: Promise<unknown>): Promise<MeilisearchError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof MeilisearchError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request carries the key and its JSON, and its answer is the parsed one", async () => {
  const { client, server } = await clientOf({
    [READS]: { body: '{"n":9007199254740993,"e":"\u20ac"}' },
    [ADDS]: TASK,
    [UPDATES]: TASK,
  });
  const read = await client.send(READ, bounds());
  expect(JSON.stringify(read.body)).toBe('{"n":9007199254740993,"e":"\u20ac"}');
  expect(read).toMatchObject({ bytes: 32, weight: 32 + 2 * 64 });
  expect((await client.send(ADD, bounds())).body).toEqual({ taskUid: 7 });
  expect((await client.send(UPDATE, bounds())).body).toEqual({ taskUid: 7 });
  expect(server.asked()).toEqual([READS, ADDS, UPDATES]);
  for (const { headers } of server.requests) {
    expect(headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
    });
  }
  for (const { text, headers } of server.requests.slice(1)) {
    expect([text, headers["content-type"]]).toEqual(['[{"id":1}]', "application/json"]);
  }
});

test("a connection without a key signs in with nothing", async () => {
  const { client, server } = await clientOf({ [READS]: { body: {} }, [UPDATES]: TASK }, { password: "" });
  await client.send(READ, bounds());
  await client.send(UPDATE, bounds());
  for (const { headers } of server.requests) expect(headers).not.toHaveProperty("authorization");
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "The server's answer is not one of Meilisearch."],
    ["without an end", { body: "[".repeat(100) }, "The server's answer is not one of Meilisearch."],
    [
      "a refusal of no JSON",
      { status: 400, body: "[".repeat(100) },
      "The server answered HTTP 400 without a word of Meilisearch.",
    ],
    ["another success", { status: 206, body: {} }, "The server answered HTTP 206 without a word of Meilisearch."],
    [
      "a switch of protocols",
      { status: 101, headers: { connection: "x" } },
      "The server switched the connection to another protocol",
    ],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, ""],
  ])("%s", async (_what, answer, sentence) => {
    const { client } = await clientOf({ [READS]: answer, [ADDS]: answer, [UPDATES]: answer });
    const read = await refusal(client.send(READ, bounds()));
    expect(read.kind).toBe("connection");
    expect(read.message).toStartWith(sentence);
    for (const [, write] of BOTH) {
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its method.
      const { message } = await refusal(client.send(write, bounds()));
      // A request that was refused was not carried out; every other answer leaves it open.
      if ("status" in answer && answer.status === 400) expect(message).not.toContain(MAY_HAVE_RUN);
      else expect(message).toEndWith(MAY_HAVE_RUN);
    }
  });

  test("a redirect is not followed, and the key goes nowhere else", async () => {
    const other = await fakeServer({ [READS]: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf({
      [READS]: { status: 302, headers: { location: `http://127.0.0.1:${other.port}/` } },
    });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toContain("redirect");
    expect(server.requests).toHaveLength(1);
    server.answers.set(ADDS, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } });
    const write = await refusal(client.send(ADD, bounds()));
    expect(write.message).toBe(`${refused.message} ${MAY_HAVE_RUN}`);
    expect(server.requests).toHaveLength(2);
    expect(other.sockets.dialled).toBe(0);
  });

  test.each<[string, string]>([
    ["the key", JSON.stringify({ deep: [`Bearer ${KEY}`] })],
    ["the key as a name", JSON.stringify({ [KEY]: 1 })],
    ["the key with its slash escaped", JSON.stringify([KEY]).replaceAll("/", "\\/")],
    ["the key in escapes", JSON.stringify([KEY]).replace("fix", "\\u0066ix")],
    ["the key in an address", JSON.stringify([`https://x/?k=${encodeURIComponent(KEY)}`])],
    [
      "the key in an address in lower case",
      JSON.stringify([encodeURIComponent(KEY).replaceAll(/%../g, (byte) => byte.toLowerCase())]),
    ],
  ])("one that repeats %s is not shown", async (_what, body) => {
    const { client } = await clientOf({ [READS]: { body } });
    const refused = await refusal(client.send(READ, bounds()));
    expect(refused.message).toBe(
      "The server's answer repeats the API key this connection signs in with, so it is not shown. Where a document holds it, name the other fields to read, or sign in with another key.",
    );
  });

  test("a key that ordinary documents may hold by chance hides none of them", async () => {
    const { client } = await clientOf({ [READS]: { body: ["red"] } }, { password: "red" });
    expect((await client.send(READ, bounds())).body).toEqual(["red"]);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ [READS]: stall, [ADDS]: stall });
    const read = await refusal(client.send(READ, bounds(50)));
    expect(read).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const write = await refusal(client.send(ADD, bounds(50)));
    expect(write.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
  });

  test.each(BOTH)("before %s was sent, which no write is said to have survived", async (_what, request, target) => {
    const { client, server } = await clientOf({ [target]: TASK });
    expect((await refusal(client.send(request, bounds(0)))).message).toBe(
      "No time was left to send the request. Nothing was written.",
    );
    expect((await refusal(client.send(READ, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(READ, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    expect(await refusal(client.send(request, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled. Nothing was written.",
    });
    client.close();
    expect((await refusal(client.send(request, bounds()))).message).toBe(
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

  test.each(BOTH)(
    "%s that was sent is told by its own answer, whatever is cancelled meanwhile",
    async (_what, request, target) => {
      const stop = new AbortController();
      const { client } = await clientOf({
        [target]: () => {
          stop.abort();
          return TASK;
        },
      });
      expect((await client.send(request, bounds(5_000, stop.signal))).body).toEqual({ taskUid: 7 });
    },
  );

  test("a write that waits for a socket is never sent once it was cancelled", async () => {
    const held: (() => void)[] = [];
    const { client, server } = await clientOf({
      [READS]: (_request, response) => {
        held.push(() => response.end("{}"));
        return undefined;
      },
      [ADDS]: TASK,
    });
    const reads = Array.from({ length: 4 }, () => client.send(READ, bounds()));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all four.
    while (held.length < 4) await Bun.sleep(1);
    const stop = new AbortController();
    const waiting = refusal(client.send(ADD, bounds(5_000, stop.signal)));
    const after = client.send(ADD, bounds());
    stop.abort();
    expect(await waiting).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled. Nothing was written.",
    });
    for (const end of held) end();
    // The requests that were out and the one behind it are untouched.
    expect((await Promise.all(reads)).map(({ body }) => body)).toEqual([{}, {}, {}, {}]);
    expect((await after).body).toEqual({ taskUid: 7 });
    expect(server.asked().filter((target) => target === ADDS)).toHaveLength(1);
  });

  test("a write that waits for a socket until its time is over is never sent, and is told so", async () => {
    const { client, server } = await clientOf({ [READS]: stall, [ADDS]: TASK });
    const reads = Array.from({ length: 4 }, () => client.send(READ, bounds()).catch(() => undefined));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all four.
    while (server.requests.length < 4) await Bun.sleep(1);
    expect(await refusal(client.send(ADD, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "No time was left to send the request. Nothing was written.",
    });
    client.close();
    await Promise.all(reads);
    expect(server.asked()).not.toContain(ADDS);
  });

  test.each(BOTH)(
    "by the close of the connection, which leaves %s that is out unsure",
    async (_what, request, target) => {
      const { client, server } = await clientOf({ [target]: stall });
      const write = refusal(client.send(request, bounds()));
      // oxlint-disable-next-line no-await-in-loop -- waits until the server has the write.
      while (server.requests.length === 0) await Bun.sleep(1);
      client.close();
      expect((await write).message).toBe(`The connection was closed before the server answered. ${MAY_HAVE_RUN}`);
    },
  );

  test.each(BOTH)(
    "a while after a cancel, where %s that was sent is not answered",
    async (_what, request, target) => {
      const stop = new AbortController();
      const { client } = await clientOf({
        [target]: () => {
          stop.abort();
          return undefined;
        },
      });
      const started = performance.now();
      const cancelled = await refusal(client.send(request, bounds(20_000, stop.signal)));
      expect(cancelled).toMatchObject({ kind: "cancelled", message: `The request was cancelled. ${MAY_HAVE_RUN}` });
      expect(performance.now() - started).toBeWithin(4_500, 8_000);
    },
    15_000,
  );

  test("an update that finds no server is told as one that wrote nothing could be told", async () => {
    const { client, server } = await clientOf({});
    await server.close();
    expect((await refusal(client.send(UPDATE, bounds()))).kind).toBe("connection");
  });

  test.each(BOTH)("by a server that breaks off, and %s is not sent again", async (_what, request, target) => {
    const { client, server } = await clientOf({
      [target]: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    const refused = await refusal(client.send(request, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(MAY_HAVE_RUN);
    expect(server.requests).toHaveLength(1);
  });

  test.each(BOTH)("a fault of the server leaves %s unsure, and a refusal does not", async (_what, request, target) => {
    const { client, server } = await clientOf({ [target]: errorAnswer(500, "internal", "broken") });
    expect((await refusal(client.send(request, bounds()))).message).toBe(`broken. ${MAY_HAVE_RUN}`);
    server.answers.set(target, errorAnswer(400, "bad_request", "Invalid body"));
    expect((await refusal(client.send(request, bounds()))).message).toBe("Invalid body.");
    expect(server.requests).toHaveLength(2);
  });
});

test("an answer over 32 MiB is not read to its end, and one of too many values is not parsed", async () => {
  const { client, server } = await clientOf({ [READS]: { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` } });
  expect(await refusal(client.send({ ...READ, remedy: "Ask for less." }, bounds()))).toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answer is larger than 32 MiB, the most one request may take. Ask for less.",
  });
  server.answers.set(ADDS, { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` });
  expect((await refusal(client.send(ADD, bounds()))).message).toBe(
    `The answer is larger than 32 MiB, the most one request may take. ${MAY_HAVE_RUN}`,
  );
  server.answers.set(READS, { body: `[${"0,".repeat(1_000_000)}0]` });
  expect((await refusal(client.send(READ, bounds()))).message).toBe(
    "The answer holds more than 1,000,000 values, the most one request may take.",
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
  expect(refused.message).toEndWith("(ECONNREFUSED). Check Host, Port and the network path.");
  for (const secret of [KEY, encodeURIComponent(KEY)]) expect(refused.stack).not.toContain(secret);
});

test("a request with a smaller bound of its own names that one", async () => {
  const { client } = await clientOf({ [READS]: { body: `{"a":"${"x".repeat(1_048_576)}"}` } });
  expect((await refusal(client.send({ ...READ, maxMib: 1 }, bounds()))).message).toBe(
    "The answer is larger than 1 MiB, the most one request may take.",
  );
});

test("an update leaves no socket of its own behind", async () => {
  const { client, server } = await clientOf({ [UPDATES]: TASK });
  await client.send(UPDATE, bounds());
  const end = performance.now() + 2_000;
  // oxlint-disable-next-line no-await-in-loop -- the server hears of the close a moment later.
  while (server.sockets.open > 0 && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(server.sockets).toEqual({ dialled: 1, open: 0 });
});

test("an update's answer in an encoding nobody asked for is none", async () => {
  const { client } = await clientOf({ [UPDATES]: { ...TASK, headers: { "content-encoding": "gzip" } } });
  expect((await refusal(client.send(UPDATE, bounds()))).message).toContain(MAY_HAVE_RUN);
});

test("a text of the server is shown whole or not at all", async () => {
  const { client } = await clientOf({});
  expect(client.shows("1.60.2")).toBe("1.60.2");
  expect(client.shows(`x ${KEY}`)).toContain("withheld");
});
