/** The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes. */
import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { GraylogError } from "../../src/errors";
import type { ApiRequest } from "../../src/routes";
import { messagesRequest } from "../../src/search";
import { BASIC, PASSWORD, TOKEN, USER_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, ok } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the client is closed before its server, in the order they were made.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function clientOf(
  answers: Record<string, Handler>,
  connection: Record<string, string> = USER_FIELDS,
): Promise<{ client: Client; server: FakeServer }> {
  const server = await fakeServer(answers);
  const fields = { host: "127.0.0.1", port: server.port, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });
const STREAMS: ApiRequest = { route: "streams" };
const SEARCH: ApiRequest = {
  route: "search",
  query: "\u20ac",
  askForLess: " Ask for less.",
  body: messagesRequest({ query: "\u20ac", start: 0, end: 1, streams: [] }, { offset: 0, limit: 1, newestFirst: true }),
};

async function refusal(work: Promise<unknown>): Promise<GraylogError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof GraylogError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("a request", () => {
  test("is the table's, signed in and saying who asks, and its answer what was sent back", async () => {
    const { client, server } = await clientOf({ streams: ok(["\u20ac"]) }, { ...USER_FIELDS, apiPath: "/logs/" });
    expect(await client.send(STREAMS, bounds())).toEqual({
      data: ["\u20ac"],
      bytes: Buffer.byteLength('["\u20ac"]'),
    });
    expect(server.requests).toHaveLength(1);
    const [{ method, url, headers, body }] = server.requests as [FakeServer["requests"][number]];
    expect([method, url, body]).toEqual(["GET", "/logs/api/streams", undefined]);
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
      "x-requested-by": "LibreDB Studio",
    });
    expect(headers).not.toHaveProperty("cookie");
  });

  test("carries its body as JSON, and the same two headers", async () => {
    const answer = { execution: { done: true }, results: { q: {} } };
    const { client, server } = await clientOf({ search: ok(answer) }, { password: TOKEN });
    expect((await client.send(SEARCH, bounds())).data).toEqual(answer);
    const [{ method, url, headers, body }] = server.requests as [FakeServer["requests"][number]];
    expect([method, url]).toEqual(["POST", "/api/views/search/sync"]);
    expect(body).toEqual(SEARCH.body);
    expect(headers).toMatchObject({
      authorization: `Basic ${Buffer.from(`${TOKEN}:token`).toString("base64")}`,
      "content-type": "application/json",
      "x-requested-by": "LibreDB Studio",
    });
  });

  test("that was refused inside an answer with 200 is a refusal", async () => {
    const failed = { execution: { done: true }, results: {}, errors: [{ description: "no luck" }] };
    const { client, server } = await clientOf({ search: ok(failed) });
    expect(await refusal(client.send(SEARCH, bounds()))).toMatchObject({ kind: "query", message: "no luck" });
    server.answers.set("streams", ok(failed));
    expect((await client.send(STREAMS, bounds())).data).toEqual(failed);
  });
});

describe("an answer that is none of Graylog's", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "connection"],
    ["nothing", { body: "" }, "connection"],
    ["nested too deeply", { body: `{"a":${"[".repeat(40)}${"]".repeat(40)}}` }, "connection"],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "connection"],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, "connection"],
  ])("%s", async (_what, answer, kind) => {
    const { client, server } = await clientOf({ streams: answer });
    expect<string>((await refusal(client.send(STREAMS, bounds()))).kind).toBe(kind);
    expect(server.requests.length).toBeLessThanOrEqual(1);
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ streams: ok([]) });
    cleanups.push(() => other.close());
    const location = `http://127.0.0.1:${other.port}/api/streams`;
    const { client, server } = await clientOf({ streams: { status: 302, headers: { location } } });
    const refused = await refusal(client.send(STREAMS, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toContain("redirect");
    expect(refused.message).not.toContain("127.0.0.1");
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ streams: stall });
    expect(await refusal(client.send(STREAMS, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    // The last of a call's requests has what the others left, and the user waited for them all.
    expect((await refusal(client.send(STREAMS, { ...bounds(50), callMs: 60_000 }))).message).toBe(
      "The server did not answer within 60 seconds.",
    );
  });

  test("by its time over TLS at a port that waits for plain HTTP, and the first request says what to check", async () => {
    const silent = createServer((socket) => socket.on("error", () => undefined)).listen(0, "127.0.0.1");
    await once(silent, "listening");
    cleanups.push(() => silent.close());
    const connection = { host: "127.0.0.1", port: (silent.address() as AddressInfo).port, ...USER_FIELDS };
    const client = createClient(readConnectionOptions({ connection, tls: { mode: "require" } }), passThroughEgress());
    cleanups.push(() => client.close());
    expect(await refusal(client.send({ route: "system" }, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second. Check Host and Port, and that the port speaks TLS.",
    });
    expect((await refusal(client.send(STREAMS, bounds(50)))).message).toBe(
      "The server did not answer within 1 second.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf({ streams: ok([]) });
    expect((await refusal(client.send(STREAMS, bounds(0)))).message).toBe("The server did not answer within 1 second.");
    // The user waited for the whole call, whatever its last request had left.
    expect((await refusal(client.send(STREAMS, { ...bounds(0), callMs: 30_000 }))).message).toBe(
      "The server did not answer within 30 seconds.",
    );
    expect(await refusal(client.send(STREAMS, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusal(client.send(STREAMS, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      system: ok({}),
      streams: () => {
        stop.abort();
        return undefined;
      },
    });
    expect((await refusal(client.send(STREAMS, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    await client.send({ route: "system" }, bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      streams: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    expect((await refusal(client.send(STREAMS, bounds()))).kind).toBe("connection");
    expect(server.requests).toHaveLength(1);
  });
});

test("a failure of the network holds no password", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(STREAMS, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("Check Host, Port and the network path, and whether the port speaks TLS.");
  for (const secret of [PASSWORD, BASIC]) expect(refused.stack).not.toContain(secret);
});

test("a server that echoes the sign-in is not shown, in an answer or in a refusal", async () => {
  for (const [connection, secrets] of [
    [USER_FIELDS, [PASSWORD, BASIC]],
    [{ password: TOKEN }, [TOKEN]],
  ] as const) {
    for (const secret of secrets) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its secret.
      const { client, server } = await clientOf({ streams: ok([`x ${secret} y`]) }, connection);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answered = await refusal(client.send(STREAMS, bounds()));
      expect(answered.message).toContain("repeats the password or token");
      server.answers.set("streams", errorAnswer(400, `you sent ${secret}`));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(client.send(STREAMS, bounds()))).message).not.toContain(secret);
    }
  }
});

test("a password is found in a message that holds it as JSON inside of JSON", async () => {
  const password = 'aB3"dEf6\\gH9&j';
  const { client } = await clientOf(
    { streams: ok({ message: JSON.stringify({ sent: password }) }) },
    { ...USER_FIELDS, password },
  );
  expect((await refusal(client.send(STREAMS, bounds()))).message).toContain("repeats the password or token");
});

test("an answer with too much in it says what makes it smaller, where the request knows that", async () => {
  const values = `[${"1,".repeat(1_000_001)}1]`;
  const { client, server } = await clientOf({ streams: { body: values }, search: { body: values } });
  const said = async (request: ApiRequest) => {
    const { kind, message } = await refusal(client.send(request, bounds(20_000)));
    return [kind, message];
  };
  const parts = "The answer holds more than 1,000,000 values, the most one request may take.";
  expect(await said(STREAMS)).toEqual(["byte-budget-refusal", parts]);
  expect(await said(SEARCH)).toEqual(["byte-budget-refusal", `${parts} Ask for less.`]);
  server.answers.set("search", { body: `"${"x".repeat(32 * 1_048_576)}"` });
  expect(await said(SEARCH)).toEqual([
    "byte-budget-refusal",
    "The answer is larger than 32 MiB, the most one request may take. Ask for less.",
  ]);
});
