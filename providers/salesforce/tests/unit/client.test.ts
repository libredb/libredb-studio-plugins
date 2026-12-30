/**
 * The one module that sends: each request word for word, nothing sent to an address an answer names, the bounds of an
 * answer, and what a request that did not complete is told as.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import { Unchanged } from "../../src/client";
import type { ApiRequest } from "../../src/operations";
import { bounds, clientAt, failureOf } from "../helpers/client";
import { fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});

async function connected(options: SalesforceOptions = {}) {
  const server = await fakeSalesforce(options);
  const client = clientAt(server.port);
  open.push(client, server);
  return { server, client };
}

const LOCATOR = "01gRO0000016PIAYA2-2000";
const V = "/services/data/v67.0";
const QUERY = { operation: "query", statement: "SELECT Id FROM Account", batchSize: 200 } as const;
const OK = { interrupt: ({ operation }) => (operation === "token" ? undefined : { body: {} }) } as SalesforceOptions;

describe("each request is the one of its page", () => {
  test.each<[ApiRequest, string, string, Record<string, string | undefined>]>([
    [{ operation: "versions" }, "GET", "/services/data/", { authorization: undefined }],
    [{ operation: "root" }, "GET", `${V}/`, {}],
    [{ operation: "objects" }, "GET", `${V}/sobjects/`, { "if-modified-since": undefined }],
    [
      { operation: "objects", since: "Tue, 29 Dec 2026 10:00:00 GMT" },
      "GET",
      `${V}/sobjects/`,
      { "if-modified-since": "Tue, 29 Dec 2026 10:00:00 GMT" },
    ],
    [{ operation: "describe", name: "A__c" }, "GET", `${V}/sobjects/A__c/describe/`, {}],
    [{ operation: "describeMany", names: ["A"] }, "POST", `${V}/composite`, { "content-type": "application/json" }],
    [QUERY, "GET", `${V}/query/?q=SELECT%20Id%20FROM%20Account`, { "sforce-query-options": "batchSize=200" }],
    [
      { operation: "more", locator: LOCATOR, batchSize: 2_000 },
      "GET",
      `${V}/query/${LOCATOR}`,
      { "sforce-query-options": "batchSize=2000" },
    ],
  ])("%j", async (request, method, url, headers) => {
    const { client, server } = await connected(OK);
    await client.send(request, bounds());
    const sent = server.requests.at(-1);
    const authorization = "Bearer 00Dexample!a-token-of-this-test-1";
    expect(sent).toMatchObject({
      method,
      url,
      headers: { accept: "application/json", "user-agent": "LibreDB-Studio" },
    });
    for (const [name, value] of Object.entries({ authorization, ...headers })) {
      expect({ name, value: sent?.headers[name] }).toEqual({ name, value });
    }
    expect(client.calls()).toBe(request.operation === "versions" ? 0 : 1);
  });
});

test("no address of an answer is called", async () => {
  let connections = 0;
  const elsewhere = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}`;
  const { client, server } = await connected({
    interrupt: ({ operation }) => {
      if (operation === "token") {
        return {
          body: { access_token: "00Dexample!x", token_type: "Bearer", instance_url: address, id: `${address}/id` },
        };
      }
      if (operation === "root") return { status: 302, headers: { location: `${address}/` } };
      const attributes = { type: "Account", url: `${address}/x` };
      return { body: { totalSize: 2, done: false, nextRecordsUrl: `${address}/next`, records: [{ attributes }] } };
    },
  });
  await client.send(QUERY, bounds());
  const { kind, message } = await failureOf(client.send({ operation: "root" }, bounds()));
  expect({ kind, message }).toEqual({
    kind: "connection",
    message:
      "The address answered with a redirect, which is not followed. The My Domain may have been renamed: copy it again from Setup, My Domain.",
  });
  await new Promise((resolve) => elsewhere.close(resolve));
  expect(connections).toBe(0);
  expect(server.asked()).toEqual(["token", "query", "root"]);
});

describe("an answer that is not taken", () => {
  test.each<[string, ApiRequest, () => string, string]>([
    ["too large", { operation: "describe", name: "A" }, () => `"${"x".repeat(8 * 1_048_576)}"`, "larger than 8 MiB"],
    ["too large for a list of objects", { operation: "objects" }, () => " ".repeat(33_554_433), "larger than 32 MiB"],
    ["too large for a small one", { operation: "root" }, () => " ".repeat(262_145), "larger than 0.25 MiB"],
  ])("%s", async (_what, request, body, said) => {
    const { client } = await connected({
      interrupt: ({ operation }) => (operation === "token" ? undefined : { body: body() }),
    });
    const { kind, message } = await failureOf(client.send(request, bounds()));
    expect(kind).toBe("byte-budget-refusal");
    expect(message).toContain(said);
  });

  test("an error of more than 1 MiB is told by its status alone", async () => {
    const { client } = await connected({
      interrupt: ({ operation }) =>
        operation === "token"
          ? undefined
          : { status: 400, body: [{ errorCode: "MALFORMED_QUERY", message: "x".repeat(1_048_576) }] },
    });
    expect((await failureOf(client.send(QUERY, bounds()))).message).toBe(
      "The address did not answer as the Salesforce API does.",
    );
  });
});

describe("a request that did not complete", () => {
  test("in its time says how long it waited", async () => {
    const { client } = await connected({
      interrupt: ({ operation }) => (operation === "root" ? "silent" : undefined),
    });
    const { kind, message } = await failureOf(
      client.send({ operation: "root" }, bounds({ deadline: Date.now() + 1_000 })),
    );
    expect({ kind, message }).toEqual({ kind: "timeout", message: "Salesforce did not answer within 1 seconds." });
    expect((await failureOf(client.send({ operation: "root" }, bounds({ deadline: Date.now() })))).message).toBe(
      "No time was left to send the request.",
    );
  });

  test("because its connection broke is told and not sent again", async () => {
    const { client, server } = await connected({
      interrupt: ({ operation }) => (operation === "query" ? "lost" : undefined),
    });
    const { kind, message } = await failureOf(client.send(QUERY, bounds()));
    expect(kind).toBe("connection");
    expect(message).toEndWith("Check My Domain and the network path.");
    expect(server.asked()).toEqual(["token", "query"]);
  });

  test("because nothing listens there counts no call", async () => {
    const { client, server } = await connected();
    await server.close();
    expect((await failureOf(client.send({ operation: "root" }, bounds()))).kind).toBe("connection");
    expect(client.calls()).toBe(0);
  });

  test("because nothing listens there any more, once a token is held, counts none either", async () => {
    const { client, server } = await connected();
    await client.signIn(bounds());
    await server.close();
    expect((await failureOf(client.send({ operation: "root" }, bounds()))).kind).toBe("connection");
    expect(client.calls()).toBe(0);
  });

  test("a stopped query says what Salesforce may still do", async () => {
    const stop = new AbortController();
    const { client, server } = await connected({
      interrupt: ({ operation }) => (operation === "query" ? "silent" : undefined),
    });
    const stopped = failureOf(client.send(QUERY, bounds({ signal: stop.signal })));
    while (server.count("query") === 0) await Bun.sleep(1);
    stop.abort();
    const { kind, message } = await stopped;
    expect(kind).toBe("cancelled");
    expect(message).toBe(
      "Stopped. Salesforce was not told, as it has no way to: the query may run on there until it ends or times out, and its API call is counted once it arrived.",
    );
    expect((await failureOf(client.send(QUERY, bounds({ signal: stop.signal })))).message).toBe(
      "Stopped before anything was sent.",
    );
  });
});

test("a request has the time of its operation, a query more than the two minutes Salesforce gives it", async () => {
  const { client } = await connected(OK);
  await client.signIn(bounds());
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    const long = () => bounds({ deadline: Date.now() + 3_600_000 });
    await client.send(QUERY, long());
    await client.send({ operation: "more", locator: LOCATOR, batchSize: 200 }, long());
    await client.send({ operation: "describe", name: "A" }, long());
    await client.send({ operation: "root" }, long());
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([130_000, 130_000, 60_000, 30_000]);
  } finally {
    timeout.mockRestore();
  }
});

test("four requests are out at once, and the fifth waits", async () => {
  const { client, server } = await connected({ latencyMs: 15 });
  await client.signIn(bounds());
  await Promise.all(Array.from({ length: 9 }, () => client.send({ operation: "root" }, bounds())));
  // The token's request has a connection of its own.
  expect(server.sockets.dialled).toBe(1 + 4);
});

test("an answer that switches to another protocol is refused", async () => {
  const { client } = await connected({
    interrupt: ({ operation }) => (operation === "root" ? { status: 101 } : undefined),
  });
  const { kind, message } = await failureOf(
    client.send({ operation: "root" }, bounds({ deadline: Date.now() + 1_000 })),
  );
  expect(kind).toBe("connection");
  expect(message).toContain("switched the connection to another protocol");
});

test("that nothing changed is an answer to the list alone", async () => {
  const { client } = await connected({
    interrupt: ({ operation }) => (operation === "token" ? undefined : { status: 304 }),
  });
  await expect(client.send({ operation: "objects" }, bounds())).rejects.toBeInstanceOf(Unchanged);
  expect((await failureOf(client.send({ operation: "root" }, bounds()))).kind).toBe("connection");
});

test("a close leaves no socket behind, of the token's request, the versions' and the API's", async () => {
  const { client, server } = await connected();
  await client.send({ operation: "root" }, bounds());
  await client.send({ operation: "versions" }, bounds());
  expect(server.sockets.dialled).toBe(3);
  client.close();
  // Well before the server would end an idle one by itself.
  const until = Date.now() + 1_500;
  // oxlint-disable-next-line no-await-in-loop -- asked again until it holds.
  while (server.sockets.open > 0 && Date.now() < until) await Bun.sleep(5);
  expect(server.sockets.open).toBe(0);
});

test("an error that repeats the token is shown without it", async () => {
  const { client } = await connected({
    interrupt: ({ operation, headers }) =>
      operation === "query"
        ? { status: 400, body: [{ errorCode: "MALFORMED_QUERY", message: `wrong: ${headers.authorization}` }] }
        : undefined,
  });
  expect((await failureOf(client.send(QUERY, bounds()))).message).not.toContain("a-token-of-this-test");
});

test("the last count of the org's calls is kept, whatever the answer was", async () => {
  const { client, server } = await connected({ used: 11, allowed: 100 });
  expect(client.usage()).toBeUndefined();
  await client.send({ operation: "root" }, bounds());
  expect(client.usage()).toEqual({ used: 12, allowed: 100 });
  await failureOf(client.send({ operation: "describe", name: "Gone" }, bounds()));
  expect(client.usage()).toEqual({ used: 13, allowed: 100 });
  await client.send({ operation: "versions" }, bounds());
  expect(client.usage()).toEqual({ used: 13, allowed: 100 });
  expect({ sent: client.calls(), counted: server.calls() }).toEqual({ sent: 2, counted: 2 });
});
