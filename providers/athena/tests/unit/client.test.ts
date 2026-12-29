/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient, type AthenaRequest } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { AthenaError } from "../../src/errors";
import { KEY_FIELDS, SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function clientOf(
  answers: Record<string, Handler>,
  connection: Record<string, string> = {},
): Promise<{ client: Client; server: FakeServer }> {
  const server = await fakeServer(answers);
  const fields = { host: "127.0.0.1", port: server.port, ...KEY_FIELDS, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({
  signal,
  deadline: Date.now() + timeoutMs,
});
const LIST: AthenaRequest = { operation: "ListDataCatalogs", body: { MaxResults: 1 } };
async function refusal(work: Promise<unknown>): Promise<AthenaError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof AthenaError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request is one signed POST of the API's own form, and its answer the parsed object", async () => {
  const { client, server } = await clientOf(
    { ListDataCatalogs: { body: { DataCatalogsSummary: [] } } },
    { sessionToken: SESSION_TOKEN, region: "eu-west-1" },
  );
  expect(await client.send(LIST, bounds())).toEqual({ body: { DataCatalogsSummary: [] }, bytes: 26 });
  expect(server.requests).toHaveLength(1);
  const [{ operation, body, headers }] = server.requests as [FakeServer["requests"][number]];
  expect({ operation, body }).toEqual({ operation: "ListDataCatalogs", body: { MaxResults: 1 } });
  expect(headers).toMatchObject({
    "content-type": "application/x-amz-json-1.1",
    "x-amz-target": "AmazonAthena.ListDataCatalogs",
    "x-amz-security-token": SESSION_TOKEN,
  });
  expect(headers.authorization).toContain("/eu-west-1/athena/aws4_request");
  expect(JSON.stringify(headers)).not.toContain(SECRET_ACCESS_KEY);
});

test("the length of an answer is counted in bytes", async () => {
  const { client } = await clientOf({ ListDataCatalogs: { body: '{"a":"\u20ac"}' } });
  expect((await client.send(LIST, bounds())).bytes).toBe(11);
});

test("a wrong secret is refused as the server refuses it", async () => {
  const { client } = await clientOf({ ListDataCatalogs: { body: {} } }, { password: "another-secret" });
  expect(await refusal(client.send(LIST, bounds()))).toMatchObject({ kind: "authentication" });
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "connection"],
    ["a list", { body: "[]" }, "connection"],
    ["null", { body: "null" }, "connection"],
    ["nested too deeply", { body: `{"a":${"[".repeat(300)}${"]".repeat(300)}}` }, "byte-budget-refusal"],
    ["a refusal nested too deeply", { status: 400, body: "[".repeat(300) }, "byte-budget-refusal"],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "connection"],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, "connection"],
  ])("%s leaves open whether the server did the work", async (_what, answer, kind) => {
    const { client, server } = await clientOf({ ListDataCatalogs: answer });
    const refused = await refusal(client.send(LIST, bounds()));
    expect(refused).toMatchObject({ kind, facts: { unsettled: true } });
    expect(server.requests).toHaveLength(1);
  });

  test("a switch of protocols is named as one, and its socket is not used again", async () => {
    const { client, server } = await clientOf({ ListDataCatalogs: { status: 101, headers: { connection: "x" } } });
    expect((await refusal(client.send(LIST, bounds()))).message).toContain(
      "switched the connection to another protocol",
    );
    while (server.sockets.open > 0) await Bun.sleep(5);
  });

  test("a redirect is not followed, and the credentials go nowhere else", async () => {
    const other = await fakeServer({ ListDataCatalogs: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf(
      { ListDataCatalogs: { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } } },
      { sessionToken: SESSION_TOKEN },
    );
    const refused = await refusal(client.send(LIST, bounds()));
    expect(refused).toMatchObject({ kind: "connection" });
    expect(refused.message).toContain("redirect");
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a throttled request", () => {
  const throttled = errorAnswer("ThrottlingException", "Rate exceeded");

  test("is sent again after a pause, three times at most", async () => {
    let left = 2;
    const { client, server } = await clientOf({
      ListDataCatalogs: () => (left-- > 0 ? throttled : { body: { DataCatalogsSummary: [] } }),
    });
    const started = performance.now();
    expect((await client.send(LIST, bounds())).body).toEqual({ DataCatalogsSummary: [] });
    expect(performance.now() - started).toBeGreaterThan(700);
    expect(server.requests).toHaveLength(3);
    left = 9;
    expect(await refusal(client.send(LIST, bounds()))).toMatchObject({
      kind: "query",
      message:
        "Athena throttled the request, and did so each time it was sent again: Rate exceeded. Wait, or do less at once.",
    });
    expect(server.requests).toHaveLength(7);
  });

  test("waits for nothing once it was cancelled, or its time ran out", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({ ListDataCatalogs: throttled });
    setTimeout(() => stop.abort(), 100);
    expect((await refusal(client.send(LIST, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    expect((await refusal(client.send(LIST, bounds(200)))).kind).toBe("timeout");
    const untilSent = new AbortController();
    setTimeout(() => untilSent.abort(), 100);
    const unsent = await refusal(client.send(LIST, { ...bounds(), untilSent: untilSent.signal }));
    expect(unsent).toMatchObject({ kind: "cancelled", facts: {} });
    expect(server.requests).toHaveLength(3);
  });

  test("is not sent again where the account runs as many statements as it may", async () => {
    const more = { Reason: "CONCURRENT_QUERY_LIMIT_EXCEEDED" };
    const { client, server } = await clientOf({
      ListDataCatalogs: errorAnswer("TooManyRequestsException", "You have exceeded the limit", 400, more),
    });
    expect((await refusal(client.send(LIST, bounds()))).message).toStartWith("Too many statements run in this account");
    expect(server.requests).toHaveLength(1);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ ListDataCatalogs: stall });
    expect(await refusal(client.send(LIST, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
      facts: { unsettled: true, passing: true },
    });
  });

  test("before it was sent: no time, a signal that had fired, a close", async () => {
    const { client, server } = await clientOf({ ListDataCatalogs: { body: {} } });
    expect((await refusal(client.send(LIST, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(LIST, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      facts: {},
    });
    client.close();
    expect(await refusal(client.send(LIST, bounds()))).toMatchObject({
      kind: "connection",
      message: "The connection was closed before the request was sent.",
      facts: {},
    });
    expect(server.requests).toEqual([]);
  });

  test("by a close, those of a statement and every other", async () => {
    const held: Handler = () => undefined;
    const { client, server } = await clientOf({ ListDataCatalogs: held, GetQueryExecution: held });
    const out = [LIST, { operation: "GetQueryExecution", body: {} } as const].map((request) =>
      refusal(client.send(request, bounds(3_000))),
    );
    while (server.requests.length < 2) await Bun.sleep(5);
    client.close();
    expect((await Promise.all(out)).map(({ kind }) => kind)).toEqual(["cancelled", "cancelled"]);
  });

  test("while it waits for a socket, where it says that nothing left; once it is sent, that signal ends nothing", async () => {
    const held: (() => void)[] = [];
    const { client, server } = await clientOf({
      ListDataCatalogs: (_request, response) => {
        held.push(() => response.end("{}"));
        return undefined;
      },
    });
    const untilSent = new AbortController();
    const out = Array.from({ length: 4 }, () => client.send(LIST, { ...bounds(), untilSent: untilSent.signal }));
    while (held.length < 4) await Bun.sleep(5);
    const waiting = refusal(client.send(LIST, { ...bounds(), untilSent: untilSent.signal }));
    await Bun.sleep(20);
    untilSent.abort();
    expect(await waiting).toMatchObject({ kind: "cancelled", facts: {} });
    for (const answer of held) answer();
    expect((await Promise.all(out)).map(({ bytes }) => bytes)).toEqual([2, 2, 2, 2]);
    expect(server.requests).toHaveLength(4);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    let first = true;
    const { client, server } = await clientOf({
      ListDataCatalogs: () => {
        if (!first) return { body: {} };
        first = false;
        stop.abort();
        return undefined;
      },
    });
    expect(await refusal(client.send(LIST, bounds(5_000, stop.signal)))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
      facts: { unsettled: true },
    });
    expect(await client.send(LIST, bounds())).toEqual({ body: {}, bytes: 2 });
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, or that has a fault, which another try may pass", async () => {
    const broken: Handler = (_request, response) => {
      response.destroy();
      return undefined;
    };
    const { client, server } = await clientOf({ ListDataCatalogs: broken });
    const facts = { unsettled: true, passing: true };
    expect(await refusal(client.send(LIST, bounds()))).toMatchObject({ kind: "connection", facts });
    // Whether it is sent again is for the module that knows what it does.
    expect(server.requests).toHaveLength(1);
    server.answers.ListDataCatalogs = { status: 502, body: "<html>Bad gateway</html>" };
    expect(await refusal(client.send(LIST, bounds()))).toMatchObject({
      kind: "connection",
      message: "Athena could not answer: HTTP status 502.",
      facts,
    });
  });
});

test("an answer over 32 MiB is not read to its end", async () => {
  const large = { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` };
  const { client } = await clientOf({ ListDataCatalogs: large, GetQueryResults: large });
  expect(await refusal(client.send(LIST, bounds()))).toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answer is larger than 32 MiB, the most one request may take.",
  });
  expect(await refusal(client.send({ operation: "GetQueryResults", body: {} }, bounds()))).toMatchObject({
    message: "A page of the result is larger than 32 MiB. Select fewer or narrower columns.",
  });
});

test("a failure of the network holds no credential, and says that nothing arrived", async () => {
  const { client, server } = await clientOf({}, { sessionToken: SESSION_TOKEN });
  await server.close();
  const refused = await refusal(client.send(LIST, bounds()));
  expect(refused).toMatchObject({ kind: "connection", facts: { unsettled: false } });
  expect(refused.message).toEndWith("Check Host, Port and the network path.");
  for (const secret of [SECRET_ACCESS_KEY, SESSION_TOKEN]) expect(refused.stack).not.toContain(secret);
});

test("nothing of the environment changes where a request goes or how it is signed", async () => {
  const planted = {
    AWS_ACCESS_KEY_ID: "ENVKEY",
    AWS_PROFILE: "other",
    AWS_REGION: "eu-north-1",
    HTTP_PROXY: "http://127.0.0.1:1",
  };
  const before = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]));
  Object.assign(process.env, planted);
  cleanups.push(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const { client, server } = await clientOf({ ListDataCatalogs: { body: {} } });
  await client.send(LIST, bounds());
  expect(server.requests[0]?.headers.authorization).toContain(`Credential=${KEY_FIELDS.user}/`);
  expect(server.requests[0]?.headers.authorization).toContain("/us-east-1/athena/");
});
