/** The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { LokiError } from "../../src/errors";
import type { ApiRequest } from "../../src/routes";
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
const LABELS: ApiRequest = { route: "labels", params: { start: "1", end: "2" } };

async function refusal(work: Promise<unknown>): Promise<LokiError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof LokiError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("a request", () => {
  test("is a GET of the table's, signed in, for the tenant, and its answer what stands in data", async () => {
    const { client, server } = await clientOf(
      { labels: ok(["\u20ac"]) },
      { ...USER_FIELDS, tenant: "shop|bank", apiPath: "/logs/" },
    );
    expect(await client.send(LABELS, bounds())).toEqual({
      data: ["\u20ac"],
      bytes: Buffer.byteLength('{"status":"success","data":["\u20ac"]}'),
      warnings: [],
    });
    expect(server.requests).toHaveLength(1);
    const [{ method, url, headers }] = server.requests as [FakeServer["requests"][number]];
    expect([method, url]).toEqual(["GET", "/logs/loki/api/v1/labels?start=1&end=2"]);
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
      "x-scope-orgid": "shop|bank",
    });
    // The labels of a line are read as one group.
    expect(headers).not.toHaveProperty("x-loki-response-encoding-flags");
  });

  test("carries a token, or nothing where there is nothing", async () => {
    const token = await clientOf({ labels: ok() }, { password: TOKEN });
    await token.client.send(LABELS, bounds());
    expect(token.server.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const none = await clientOf({ labels: ok() }, {});
    expect((await none.client.send(LABELS, bounds())).data).toBeUndefined();
    expect(none.server.requests[0]?.headers).not.toHaveProperty("authorization");
    expect(none.server.requests[0]?.headers).not.toHaveProperty("x-scope-orgid");
  });

  test("answers an object without an envelope as it is", async () => {
    const { client } = await clientOf({ detectedFields: { body: "{}" } });
    expect((await client.send({ route: "detectedFields" }, bounds())).data).toEqual({});
  });

  test("hands on ten warnings of the server, without the credential", async () => {
    const warnings = [`you are ${PASSWORD}`, ...Array.from({ length: 20 }, (_, at) => `warning ${at}`)];
    const { client } = await clientOf(
      { labels: { body: { status: "success", data: [], warnings } } },
      { password: TOKEN },
    );
    expect((await client.send(LABELS, bounds())).warnings).toHaveLength(10);
  });
});

describe("an answer that is none of Loki's", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "connection"],
    ["a list", { body: "[]" }, "connection"],
    ["null", { body: "null" }, "connection"],
    ["an object without the envelope", { body: { data: [] } }, "connection"],
    ["an error under a 200", { body: { status: "error" } }, "connection"],
    ["warnings that are none", { body: { status: "success", warnings: "x" } }, "connection"],
    ["nested too deeply", { body: `{"a":${"[".repeat(40)}${"]".repeat(40)}}` }, "byte-budget-refusal"],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "connection"],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, "connection"],
  ])("%s", async (_what, answer, kind) => {
    const { client, server } = await clientOf({ labels: answer });
    expect<string>((await refusal(client.send(LABELS, bounds()))).kind).toBe(kind);
    expect(server.requests.length).toBeLessThanOrEqual(1);
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ labels: ok() });
    cleanups.push(() => other.close());
    const location = `http://127.0.0.1:${other.port}/loki/api/v1/labels`;
    const { client, server } = await clientOf({ labels: { status: 302, headers: { location } } });
    const refused = await refusal(client.send(LABELS, bounds()));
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
    const { client } = await clientOf({ labels: stall });
    expect(await refusal(client.send(LABELS, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    // The last of a call's requests has what the others left, and the user waited for them all.
    expect((await refusal(client.send(LABELS, { ...bounds(50), callMs: 60_000 }))).message).toBe(
      "The server did not answer within 60 seconds.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf({ labels: ok() });
    expect((await refusal(client.send(LABELS, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(LABELS, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusal(client.send(LABELS, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      buildInfo: { body: {} },
      labels: () => {
        stop.abort();
        return undefined;
      },
    });
    expect((await refusal(client.send(LABELS, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    await client.send({ route: "buildInfo" }, bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      labels: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    expect((await refusal(client.send(LABELS, bounds()))).kind).toBe("connection");
    expect(server.requests).toHaveLength(1);
  });
});

test("a failure of the network holds no password", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(LABELS, bounds()));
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
      const { client, server } = await clientOf({ labels: ok([`x ${secret} y`]) }, connection);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answered = await refusal(client.send(LABELS, bounds()));
      expect(answered.message).toContain("repeats the password or token");
      server.answers.set("labels", errorAnswer(400, `you sent ${secret}`));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(client.send(LABELS, bounds()))).message).not.toContain(secret);
    }
  }
});

test("a password is found in an answer that writes its signs by their number", async () => {
  const password = "aB3<dEf6>gH9&j";
  const written = password.replace(/[<>&]/g, (sign) => `\\u00${sign.charCodeAt(0).toString(16)}`);
  const { client } = await clientOf(
    { labels: { body: `{"status":"success","data":["x ${written} y"]}` } },
    { ...USER_FIELDS, password },
  );
  expect((await refusal(client.send(LABELS, bounds()))).message).toContain("repeats the password or token");
});

test("an answer with too many values says what makes it smaller, by what was asked for", async () => {
  const body = `{"status":"success","data":[${"1,".repeat(1_000_001)}1]}`;
  const { client } = await clientOf({ labels: { body }, query: { body }, queryRange: { body } });
  const said = async (request: Parameters<typeof client.send>[0]) =>
    (await refusal(client.send(request, bounds()))).message.replace(/^.* may take\./, "");
  const query = "x";
  expect(await said(LABELS)).toBe("");
  const less = " Write a longer step, or take fewer series with sum by.";
  expect(await said({ route: "query", params: { query } })).toBe(less);
  expect(await said({ route: "queryRange", params: { query, step: "1" } })).toBe(less);
  expect(await said({ route: "queryRange", params: { query, direction: "forward" } })).toBe(
    " Read fewer lines with limit, or a shorter range.",
  );
});
