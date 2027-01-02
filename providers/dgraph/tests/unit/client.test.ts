/**
 * The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, createServer } from "node:net";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DgraphError } from "../../src/errors";
import type { AnswerBody } from "../../src/rows";
import { PASSWORD, SECURITY_TOKEN, USER } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  LOGINS,
  QUERIES,
  tokenAnswer,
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
  const fields = { host: "127.0.0.1", port: server.port, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

const bounds = (signal = new AbortController().signal, callMs = 5_000) => ({ signal, callMs });
const TEXT = "{ q(func: has(name)) { name } }";
const EXPIRED = errorAnswer("rpc error: code = Unauthenticated desc = Token is expired", "Error");

async function refusal(work: Promise<unknown>): Promise<DgraphError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DgraphError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

async function allOf(body: AnswerBody): Promise<string> {
  const parts: Buffer[] = [];
  // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
  for (let part = await body.read(); part !== null; part = await body.read()) parts.push(part);
  return Buffer.concat(parts).toString("utf8");
}

const tokensOf = (server: FakeServer) =>
  server.requests.map(({ target, headers }) => [target, headers["x-dgraph-accesstoken"]]);

describe("what a request carries", () => {
  test("of nobody is no credential", async () => {
    const { client, server } = await clientOf({
      [QUERIES]: { body: { data: { q: [] } } },
      "GET /health": { body: [] },
    });
    expect(await client.data(TEXT, bounds())).toEqual({ q: [] });
    expect(await client.ask({ route: "health" }, bounds())).toEqual([]);
    for (const { headers } of server.requests) {
      expect(headers["user-agent"]).toBe("LibreDB-Studio");
      expect(Object.keys(headers).filter((name) => /auth|dgraph/.test(name))).toEqual([]);
    }
    expect(server.requests[0]).toMatchObject({
      body: { query: TEXT },
      headers: { "content-type": "application/json" },
    });
  });

  test("of a security token is that token, for the server and for a proxy", async () => {
    const { client, server } = await clientOf({ [QUERIES]: { body: { data: {} } } }, { password: SECURITY_TOKEN });
    await client.data(TEXT, bounds());
    expect(server.requests[0]?.headers).toMatchObject({
      "x-dgraph-authtoken": SECURITY_TOKEN,
      authorization: `Bearer ${SECURITY_TOKEN}`,
    });
    expect(server.asked()).toEqual([QUERIES]);
  });

  test("of a user is the token of one sign-in", async () => {
    const answers = { [LOGINS]: tokenAnswer("t1"), [QUERIES]: { body: { data: {} } } };
    const { client, server } = await clientOf(answers, { ...USER, tenant: "2" });
    await Promise.all([client.data(TEXT, bounds()), client.data(TEXT, bounds())]);
    expect(tokensOf(server)).toEqual([
      [LOGINS, undefined],
      [QUERIES, "t1"],
      [QUERIES, "t1"],
    ]);
    expect(server.requests[0]?.body).toMatchObject({ variables: { u: "ann", p: PASSWORD, n: 2 } });
  });

  test("goes behind the path prefix", async () => {
    const { client, server } = await clientOf({ "GET /graph/state": { body: {} } }, { apiPath: "/graph/" });
    await client.ask({ route: "state" }, bounds());
    expect(server.asked()).toEqual(["GET /graph/state"]);
  });
});

describe("a token that is over", () => {
  const expiring =
    (good: string): Handler =>
    (request) =>
      request.headers["x-dgraph-accesstoken"] === good ? { body: { data: { q: [{ n: 1 }] } } } : EXPIRED;
  const counted = (): Handler => {
    let count = 0;
    return () => tokenAnswer(`t${(count += 1)}`);
  };

  test.each(["data", "query"] as const)("is followed by a new one and the same request: %s", async (how) => {
    const { client, server } = await clientOf({ [LOGINS]: counted(), [QUERIES]: expiring("t2") }, USER);
    const answer = await client[how](TEXT, bounds());
    if (how === "query") expect(await allOf(answer as AnswerBody)).toBe('{"data":{"q":[{"n":1}]}}');
    expect(tokensOf(server)).toEqual([
      [LOGINS, undefined],
      [QUERIES, "t1"],
      [LOGINS, undefined],
      [QUERIES, "t2"],
    ]);
  });

  test("twice is the failure, and the next request signs in anew", async () => {
    const { client, server } = await clientOf({ [LOGINS]: counted(), [QUERIES]: expiring("t3") }, USER);
    expect(await refusal(client.query(TEXT, bounds()))).toMatchObject({
      kind: "authentication",
      message: "Dgraph no longer accepts this sign-in. Dgraph says: Token is expired.",
    });
    expect(server.requests).toHaveLength(4);
    expect(await client.data(TEXT, bounds())).toEqual({ q: [{ n: 1 }] });
    expect(server.requests).toHaveLength(6);
  });

  test("is asked for anew by nobody who signed in otherwise", async () => {
    const { client, server } = await clientOf({ [QUERIES]: EXPIRED }, { password: SECURITY_TOKEN });
    expect((await refusal(client.data(TEXT, bounds()))).kind).toBe("authentication");
    expect(server.requests).toHaveLength(1);
  });
});

describe("the sign-in itself", () => {
  test("that is refused sends no query, and is tried anew", async () => {
    const wrong = errorAnswer("resolving login failed because invalid username or password");
    const { client, server } = await clientOf({ [LOGINS]: wrong }, USER);
    expect((await refusal(client.data(TEXT, bounds()))).message).toStartWith("Dgraph refused the sign-in.");
    expect((await refusal(client.query(TEXT, bounds()))).kind).toBe("authentication");
    expect(server.asked()).toEqual([LOGINS, LOGINS]);
  });

  test("gives a token that is shown in no failure, also where the server repeats it", async () => {
    const token = "a-made-up-token-0123456789";
    const { client } = await clientOf(
      { [LOGINS]: tokenAnswer(token), [QUERIES]: errorAnswer(`no use for ${token}`) },
      USER,
    );
    const { kind, message } = await refusal(client.data(TEXT, bounds()));
    expect(kind).toBe("query");
    expect(message).not.toContain(token);
  });

  test("that takes longer than the request is a timeout of the request", async () => {
    const { client } = await clientOf({ [LOGINS]: () => undefined }, USER);
    expect(await refusal(client.query(TEXT, bounds(AbortSignal.timeout(30), 30_000)))).toMatchObject({
      kind: "timeout",
      message:
        "Dgraph did not answer within 30 seconds. Narrow the query or raise Query Timeout. Where every query waits, look whether the cluster has its Zero.",
    });
    expect((await refusal(client.data(TEXT, bounds(AbortSignal.abort())))).kind).toBe("cancelled");
  });
});

describe("the answer to a query", () => {
  test("comes in parts, whatever the first of them holds", async () => {
    const parts = ['{"d', 'ata":{"q":[', '{"n":1}', "]}}"];
    const { client } = await clientOf({
      [QUERIES]: (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        const write = (at: number): void => {
          if (at === parts.length) response.end();
          else response.write(parts[at], () => setTimeout(write, 5, at + 1));
        };
        write(0);
        return undefined;
      },
    });
    expect(await allOf(await client.query(TEXT, bounds()))).toBe(parts.join(""));
  });

  test("that fails is its failure, with the place in the text", async () => {
    const { client } = await clientOf({ [QUERIES]: errorAnswer("line 1 column 8: Function name: foo is not valid.") });
    expect(await refusal(client.query(TEXT, bounds()))).toMatchObject({ kind: "query", facts: { position: 9 } });
    expect(client.failed(TEXT, '[{"message":": Predicate x is not indexed"}]')).toMatchObject({
      kind: "query",
      message: "Predicate x is not indexed.",
    });
  });

  test("that is short is left to who reads it", async () => {
    const { client } = await clientOf({ [QUERIES]: { body: "{}" } });
    expect(await allOf(await client.query(TEXT, bounds()))).toBe("{}");
  });

  test("whose end never comes says so while it is read", async () => {
    const { client } = await clientOf({
      [QUERIES]: (_request, response) => {
        response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
        response.write('{"data":{"q":[{"n":1}', () => response.destroy());
        return undefined;
      },
    });
    const broken = await refusal(client.query(TEXT, bounds()).then(allOf));
    expect(broken).toMatchObject({ kind: "connection", facts: { isCutShort: true } });
  });

  test("is stopped while it is read, and its socket ends", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      [QUERIES]: (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":{"q":[');
        return undefined;
      },
    });
    const body = await client.query(TEXT, bounds(stop.signal));
    await body.read();
    const rest = refusal(body.read());
    stop.abort();
    expect(await rest).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    body.close();
    // oxlint-disable-next-line no-await-in-loop -- waits until the server saw the end of it.
    while (server.sockets.open > 0) await Bun.sleep(1);
  });
});

describe("an answer that is none", () => {
  test.each<[string, Handler, string]>([
    ["a page", { body: "<html></html>" }, "The answer is not one of Dgraph. Check Host, Port and Path prefix."],
    ["a text", { body: '"ok"' }, "The answer is not one of Dgraph. Check Host, Port and Path prefix."],
    ["no data", { body: {} }, "The answer is not one of Dgraph. Check Host, Port and Path prefix."],
    ["of another address", { status: 404, body: "404 page not found" }, "The answer is not one of Dgraph."],
    [
      "a redirect",
      { status: 308, headers: { location: "http://127.0.0.1:1/" } },
      "The server answered with a redirect, which is not followed, so the sign-in goes nowhere else.",
    ],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "The server switched the connection"],
  ])("%s", async (_what, answer, sentence) => {
    const { client, server } = await clientOf({ [QUERIES]: answer });
    const { kind, message } = await refusal(client.data(TEXT, bounds()));
    expect(kind).toBe("connection");
    expect(message).toStartWith(sentence);
    expect(server.requests).toHaveLength(1);
  });

  test("and the figures are a text, unless they are a refusal", async () => {
    const METRICS = "GET /debug/prometheus_metrics";
    const { client, server } = await clientOf({ [METRICS]: { body: "# HELP x\nx 1\n" } });
    expect(await client.ask({ route: "metrics" }, bounds())).toBe("# HELP x\nx 1\n");
    server.answers.set(METRICS, errorAnswer("code = PermissionDenied desc = no"));
    expect((await refusal(client.ask({ route: "metrics" }, bounds()))).kind).toBe("permission");
  });

  test("of more than 32 MiB is not read to its end", async () => {
    const { client } = await clientOf({ "GET /state": { body: `{"a":"${"x".repeat(32 * 1_048_576)}"}` } });
    expect(await refusal(client.ask({ route: "state" }, bounds()))).toMatchObject({
      kind: "byte-budget-refusal",
      message: "The answer is larger than 32 MiB, the most this provider reads at once.",
    });
  });
});

describe("a request that ends early", () => {
  test("by the close of the connection, and none is sent behind it", async () => {
    const { client, server } = await clientOf({ "GET /state": () => undefined });
    const read = refusal(client.ask({ route: "state" }, bounds()));
    // oxlint-disable-next-line no-await-in-loop -- waits until the server has the request.
    while (server.requests.length === 0) await Bun.sleep(1);
    client.close();
    expect((await read).message).toBe("The connection was closed before Dgraph answered.");
    expect((await refusal(client.query(TEXT, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toHaveLength(1);
  });

  test("by its time, which is that of the call", async () => {
    const { client } = await clientOf({ "GET /state": () => undefined });
    expect((await refusal(client.ask({ route: "state" }, bounds(AbortSignal.timeout(30), 30_000)))).message).toBe(
      "Dgraph did not answer within 30 seconds.",
    );
  });

  test("by the close, behind which no text of an answer is repeated, since the tokens are forgotten", async () => {
    const token = "the-token-of-ann";
    const { client } = await clientOf({ [LOGINS]: tokenAnswer(token), [QUERIES]: { body: { data: {} } } }, USER);
    await client.data(TEXT, bounds());
    const said = JSON.stringify([{ message: `bad ${token}` }]);
    expect(client.filtered(token)).toContain("withheld");
    expect(client.failed(TEXT, said).message).toContain("withheld");
    client.close();
    expect(client.filtered(token)).toBe("(the server's text was left out because the connection is closed)");
    expect(client.failed(TEXT, said).message).toBe("The connection was closed before Dgraph answered.");
  });

  test("by the time of a question of the package's own, which no change of a query makes shorter", async () => {
    const { client } = await clientOf({ [QUERIES]: () => undefined });
    expect((await refusal(client.data(TEXT, bounds(AbortSignal.timeout(30), 10_000)))).message).toBe(
      "Dgraph did not answer within 10 seconds. Check Host, Port and the network path. Where they are right, look whether the cluster has its Zero.",
    );
  });

  test("by a server that is not there, which names no credential", async () => {
    const { client, server } = await clientOf({}, { password: SECURITY_TOKEN });
    await server.close();
    const refused = await refusal(client.data(TEXT, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith("(ECONNREFUSED). Check Host, Port, SSL / TLS and the network path.");
    expect(refused.stack).not.toContain(SECURITY_TOKEN);
  });

  test("by a server that speaks something else, as the gRPC port does", async () => {
    const server = createServer((socket) => socket.end(Buffer.from([0, 0, 6, 4, 0, 0, 0, 0, 0, 0, 5, 0, 0, 64, 0])));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => server.close());
    const connection = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
    const client = createClient(readConnectionOptions({ connection }), passThroughEgress());
    cleanups.push(() => client.close());
    expect(await refusal(client.data(TEXT, bounds()))).toMatchObject({
      kind: "connection",
      message:
        "The answer is not one of HTTP. Port takes the HTTP port of the Alpha, 8080 unless configured otherwise, and not its gRPC port.",
    });
  });

  test("by a word of the transport that repeats the credential, which is withheld", async () => {
    const password = "word-of-the-user";
    const answers = { [QUERIES]: { headers: { "content-encoding": password }, body: "x" } };
    const { client } = await clientOf(answers, { password });
    const refused = await refusal(client.data(TEXT, bounds()));
    expect(refused.message).toContain("withheld");
    expect(refused.message).not.toContain(password);
  });
});

test("six requests are out at once, and a further one waits inside its own time", async () => {
  const { client, server } = await clientOf({ "GET /state": () => undefined });
  const ask = (signal?: AbortSignal) => refusal(client.ask({ route: "state" }, bounds(signal)));
  const reads = Array.from({ length: 6 }, () => ask());
  // oxlint-disable-next-line no-await-in-loop -- waits until the server holds all six.
  while (server.requests.length < 6) await Bun.sleep(1);
  expect((await ask(AbortSignal.timeout(50))).kind).toBe("timeout");
  client.close();
  expect((await Promise.all(reads)).map(({ kind }) => kind)).toEqual(Array(6).fill("connection"));
  expect(server.requests).toHaveLength(6);
});
