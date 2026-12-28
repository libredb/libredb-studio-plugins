/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient, type DynamoRequest } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DynamodbError } from "../../src/errors";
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

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });
const LIST: DynamoRequest = { operation: "ListTables", body: { Limit: 1 } };
const DELETE: DynamoRequest = { operation: "DeleteItem", body: { TableName: "t" }, writes: true };
const MAY_HAVE_RUN = "The write may have been carried out. Read the item before you send it again.";

async function refusal(work: Promise<unknown>): Promise<DynamodbError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DynamodbError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

test("a request is one signed POST of the API's own form, and its answer the parsed object", async () => {
  const { client, server } = await clientOf(
    { ListTables: { body: { TableNames: ["a"] } } },
    { sessionToken: SESSION_TOKEN, region: "eu-west-1" },
  );
  expect(await client.send(LIST, bounds())).toEqual({ body: { TableNames: ["a"] }, bytes: 20 });
  expect(server.requests).toHaveLength(1);
  const [{ operation, body, headers }] = server.requests as [FakeServer["requests"][number]];
  expect({ operation, body }).toEqual({ operation: "ListTables", body: { Limit: 1 } });
  expect(headers).toMatchObject({
    "content-type": "application/x-amz-json-1.0",
    "x-amz-target": "DynamoDB_20120810.ListTables",
    "x-amz-security-token": SESSION_TOKEN,
  });
  expect(headers.authorization).toContain("/eu-west-1/dynamodb/aws4_request");
  expect(JSON.stringify(headers)).not.toContain(SECRET_ACCESS_KEY);
});

test("the length of an answer is counted in bytes", async () => {
  const { client } = await clientOf({ ListTables: { body: '{"a":"\u20ac"}' } });
  expect((await client.send(LIST, bounds())).bytes).toBe(11);
});

test("a wrong secret is refused as the server refuses it", async () => {
  const { client } = await clientOf({ ListTables: { body: {} } }, { password: "another-secret" });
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
  ])("%s", async (_what, answer, kind) => {
    const { client } = await clientOf({ ListTables: answer, DeleteItem: answer });
    expect(await refusal(client.send(LIST, bounds()))).toMatchObject({ kind });
    const write = await refusal(client.send(DELETE, bounds()));
    expect(write.kind as string).toBe(kind);
    expect(write.message).toEndWith(MAY_HAVE_RUN);
  });

  test("a redirect is not followed, and the credentials go nowhere else", async () => {
    const other = await fakeServer({ ListTables: { body: {} } });
    cleanups.push(() => other.close());
    const { client, server } = await clientOf(
      { ListTables: { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } } },
      { sessionToken: SESSION_TOKEN },
    );
    const refused = await refusal(client.send(LIST, bounds()));
    expect(refused).toMatchObject({ kind: "connection" });
    expect(refused.message).toContain("redirect");
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ ListTables: stall, DeleteItem: stall });
    const read = await refusal(client.send(LIST, bounds(50)));
    expect(read).toMatchObject({ kind: "timeout", message: "The server did not answer within 1 second." });
    const write = await refusal(client.send(DELETE, bounds(50)));
    expect(write.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
  });

  test("before it was sent, where no time is left, which no write is said to have survived", async () => {
    const { client, server } = await clientOf({ DeleteItem: { body: {} } });
    expect((await refusal(client.send(DELETE, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(server.requests).toEqual([]);
  });

  test("before it was sent, by a signal that had fired", async () => {
    const { client, server } = await clientOf({ DeleteItem: { body: {} } });
    const cancelled = await refusal(client.send(DELETE, bounds(5_000, AbortSignal.abort())));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    expect(server.requests).toEqual([]);
  });

  test("before it was sent, by a close, which no write is said to have survived", async () => {
    const { client, server } = await clientOf({ DeleteItem: { body: {} } });
    client.close();
    expect(await refusal(client.send(DELETE, bounds()))).toMatchObject({
      kind: "connection",
      message: "The connection was closed before the request was sent.",
    });
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      ListTables: { body: {} },
      DeleteItem: () => {
        stop.abort();
        return undefined;
      },
    });
    const cancelled = await refusal(client.send(DELETE, bounds(5_000, stop.signal)));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: `The request was cancelled. ${MAY_HAVE_RUN}` });
    expect(await client.send(LIST, bounds())).toEqual({ body: {}, bytes: 2 });
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off", async () => {
    const broken: Handler = (_request, response) => {
      response.destroy();
      return undefined;
    };
    const { client, server } = await clientOf({ DeleteItem: broken });
    const refused = await refusal(client.send(DELETE, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(MAY_HAVE_RUN);
    // It is not sent again.
    expect(server.requests).toHaveLength(1);
  });

  test("a fault of the server leaves a write unsure, and a refusal does not", async () => {
    const { client, server } = await clientOf({ DeleteItem: errorAnswer("InternalServerError", "broken", 500) });
    expect((await refusal(client.send(DELETE, bounds()))).message).toBe(`broken. ${MAY_HAVE_RUN}`);
    server.answers.DeleteItem = errorAnswer("ConditionalCheckFailedException", "The conditional request failed");
    expect((await refusal(client.send(DELETE, bounds()))).message).toBe("The conditional request failed");
    expect(server.requests).toHaveLength(2);
  });
});

test("an answer over 16 MiB is not read to its end", async () => {
  const { client } = await clientOf({ ListTables: { body: `{"a":"${"x".repeat(16 * 1_048_576)}"}` } });
  expect(await refusal(client.send(LIST, bounds()))).toMatchObject({
    kind: "byte-budget-refusal",
    message:
      "The answer is larger than 16 MiB, the most one request may take. Ask for fewer items with Limit, or for fewer attributes.",
  });
});

test("a failure of the network holds no credential", async () => {
  const { client, server } = await clientOf({}, { sessionToken: SESSION_TOKEN });
  await server.close();
  const refused = await refusal(client.send(LIST, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("Check Host, Port and the network path.");
  for (const secret of [SECRET_ACCESS_KEY, SESSION_TOKEN]) expect(refused.stack).not.toContain(secret);
});
