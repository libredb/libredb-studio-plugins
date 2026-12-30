/** The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { SolrError } from "../../src/errors";
import type { SolrRequest } from "../../src/routes";
import { BASIC, PASSWORD, USER_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, ok } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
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
const SELECT: SolrRequest = { route: "select", name: "products", body: '{"query":"*:*"}' };
const UPDATE: SolrRequest = { route: "update", name: "products", body: '{"commit":{}}' };
const MAY_HAVE_RUN = "The write may have been carried out. Read the documents before you send it again.";

async function refusal(work: Promise<unknown>): Promise<SolrError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof SolrError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request is one of the table's, signed in, and its answer the parsed object", async () => {
  const { client, server } = await clientOf({ select: ok({ response: { numFound: 9_007_199_254_740_991 } }) });
  const { body, bytes, partial } = await client.send(SELECT, bounds());
  expect(body.response).toEqual({ numFound: 9_007_199_254_740_991 });
  expect({ bytes, partial }).toEqual({ bytes: JSON.stringify(body).length, partial: false });
  expect(server.requests).toHaveLength(1);
  const [{ method, url, text, headers }] = server.requests as [FakeServer["requests"][number]];
  expect({ method, text }).toEqual({ method: "POST", text: '{"query":"*:*"}' });
  expect(url).toBe("/solr/products/select?wt=json&indent=false&echoParams=none&expandMacros=false&timeAllowed=4500");
  expect(headers).toMatchObject({ authorization: `Basic ${BASIC}`, accept: "application/json" });
  expect(headers["content-type"]).toStartWith("application/json");
});

test("the server searches for less than the request may take, and for a moment at least", async () => {
  const { client, server } = await clientOf({ select: ok() });
  await client.send(SELECT, bounds(300));
  expect(server.requests[0]?.params.timeAllowed).toBe("100");
});

test("a connection without a user sends no sign-in, and a GET no body", async () => {
  const { client, server } = await clientOf({ system: ok() }, {});
  await client.send({ route: "system" }, bounds());
  expect(server.requests[0]).toMatchObject({ method: "GET", text: "" });
  expect(server.requests[0]?.headers.authorization).toBeUndefined();
});

test("the length of an answer is counted in bytes", async () => {
  const { client } = await clientOf({ system: { body: '{"responseHeader":{},"a":"\u20ac"}' } });
  expect((await client.send({ route: "system" }, bounds())).bytes).toBe(31);
});

test.each([[true], ["omitted"], ["true"]])("a partial answer is handed on as one: %j", async (partialResults) => {
  const { client } = await clientOf({ select: { body: { responseHeader: { status: 0, partialResults } } } });
  expect((await client.send(SELECT, bounds())).partial).toBeTrue();
});

describe("an answer that is none of Solr's", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "connection"],
    ["a list", { body: "[]" }, "connection"],
    ["null", { body: "null" }, "connection"],
    ["an object without the header", { body: { version: { number: "9" } } }, "connection"],
    ["nested too deeply", { body: `{"a":${"[".repeat(70)}${"]".repeat(70)}}` }, "byte-budget-refusal"],
    ["a refusal nested too deeply", { status: 400, body: "[".repeat(70) }, "byte-budget-refusal"],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "connection"],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, "connection"],
  ])("%s", async (_what, answer, kind) => {
    const { client } = await clientOf({ select: answer, update: answer });
    expect((await refusal(client.send(SELECT, bounds()))).kind as string).toBe(kind);
    const write = await refusal(client.send(UPDATE, bounds()));
    expect(write.kind as string).toBe(kind);
    expect(write.message).toEndWith(MAY_HAVE_RUN);
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ select: ok() });
    cleanups.push(() => other.close());
    const location = `http://127.0.0.1:${other.port}/solr/products/select`;
    const { client, server } = await clientOf({ select: { status: 307, headers: { location } } });
    const refused = await refusal(client.send(SELECT, bounds()));
    expect(refused).toMatchObject({ kind: "connection" });
    expect(refused.message).toContain("redirect");
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ select: stall, update: stall });
    expect(await refusal(client.send(SELECT, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const write = await refusal(client.send(UPDATE, bounds(50)));
    expect(write.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
  });

  test("before it was sent, which no write is said to have survived", async () => {
    const { client, server } = await clientOf({ update: ok() });
    expect((await refusal(client.send(UPDATE, bounds(0)))).message).toBe("No time was left to send the request.");
    const cancelled = await refusal(client.send(UPDATE, bounds(5_000, AbortSignal.abort())));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    client.close();
    expect(await refusal(client.send(UPDATE, bounds()))).toMatchObject({
      kind: "connection",
      message: "The connection was closed before the request was sent.",
    });
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      system: ok(),
      update: () => {
        stop.abort();
        return undefined;
      },
    });
    const cancelled = await refusal(client.send(UPDATE, bounds(5_000, stop.signal)));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: `The request was cancelled. ${MAY_HAVE_RUN}` });
    await client.send({ route: "system" }, bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      update: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    const refused = await refusal(client.send(UPDATE, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(MAY_HAVE_RUN);
    expect(server.requests).toHaveLength(1);
  });

  test("a fault of the server leaves a write unsure, and a refusal does not", async () => {
    const { client, server } = await clientOf({ update: errorAnswer(500, "broken") });
    expect((await refusal(client.send(UPDATE, bounds()))).message).toBe(`broken. ${MAY_HAVE_RUN}`);
    server.answers.set("update", errorAnswer(400, "ERROR: [doc=1] unknown field"));
    expect((await refusal(client.send(UPDATE, bounds()))).message).toBe("ERROR: [doc=1] unknown field.");
    expect(server.requests).toHaveLength(2);
  });
});

test("a request with a smaller bound of its own names that one", async () => {
  const { client } = await clientOf({ select: ok({ a: "x".repeat(1_048_576) }) });
  expect((await refusal(client.send({ ...SELECT, maxMib: 1 }, bounds()))).message).toStartWith(
    "The answer is larger than 1 MiB, the most one request may take. Ask for fewer documents with limit",
  );
});

test("a failure of the network holds no password", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(SELECT, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("Check Host, Port and the network path.");
  for (const secret of [PASSWORD, BASIC]) expect(refused.stack).not.toContain(secret);
});

test("a server that echoes the sign-in is not shown, in an answer or in a refusal", async () => {
  const { client, server } = await clientOf({ system: ok({ a: `Basic ${BASIC}` }) });
  const answered = await refusal(client.send({ route: "system" }, bounds()));
  expect(answered.message).toContain("repeats the Authorization header");
  for (const secret of [PASSWORD, BASIC]) {
    server.answers.set("system", errorAnswer(400, `you sent ${secret}`));
    // oxlint-disable-next-line no-await-in-loop -- one refusal at a time, so a failure names its secret.
    expect((await refusal(client.send({ route: "system" }, bounds()))).message).not.toContain(secret);
  }
});
