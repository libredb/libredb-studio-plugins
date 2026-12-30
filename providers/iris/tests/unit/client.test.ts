/** What leaves for the server: two routes and no other, how many requests at once, and what a failure of each says. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { type Client, createClient, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { IrisError } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { type Answer, DONE, fakeServer, type Handler, page, sqlError } from "../helpers/fake-server";
import { until } from "../helpers/served";

const ONE = { columns: ["a INTEGER"], rows: [["1"]] };
const closing: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

const bounds = (more: Partial<RequestBounds> = {}): RequestBounds => ({
  signal: new AbortController().signal,
  timeoutMs: 5_000,
  maxMiB: 1,
  ...more,
});

async function started(answers: Readonly<Record<string, Handler>>, fields: Readonly<Record<string, string>> = {}) {
  const server = await fakeServer(answers);
  const connection = { host: "127.0.0.1", port: server.port, ...SIGN_IN, ...fields };
  const client = createClient(readConnectionOptions({ connection }), passThroughEgress());
  closing.push(server.close, () => client.close());
  return { server, client };
}

async function failure(work: Promise<unknown>): Promise<IrisError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error instanceof IrisError) return error;
  throw error ?? new Error("nothing failed");
}

const ask = (client: Client, sql = "q", more: Partial<RequestBounds> = {}) =>
  client.query({ sql, max: 5 }, bounds(more));

describe("a request", () => {
  test("goes to one of two routes, with the sign-in and without a cookie", async () => {
    const { server, client } = await started({
      q: ONE,
      cookie: { headers: { "set-cookie": "CSPSESSIONID=1" }, body: DONE.body },
    });
    await client.root(bounds());
    await ask(client, "cookie");
    await client.query({ sql: "q", parameters: ["x"], max: 7 }, bounds());
    await client.queryForStop({ sql: "q", max: 1 }, bounds());
    expect(server.requests.map(({ method, path, max }) => [method, path, max])).toEqual([
      ["GET", "/api/atelier/", undefined],
      ["POST", "/api/atelier/v6/USER/action/query", "5"],
      ["POST", "/api/atelier/v6/USER/action/query", "7"],
      ["POST", "/api/atelier/v6/USER/action/query", "1"],
    ]);
    expect(server.requests[2]).toMatchObject({ sql: "q", parameters: ["x"] });
    for (const { headers } of server.requests) {
      expect(headers.authorization).toBe(`Basic ${BASIC}`);
      expect(headers.cookie).toBeUndefined();
    }
  });

  test("names the namespace and the path of the connection", async () => {
    const { server, client } = await started({ q: DONE }, { database: "%SYS", apiPath: "/csp/api/atelier/" });
    await ask(client);
    expect(server.requests[0]?.path).toBe("/csp/api/atelier/v6/%25SYS/action/query");
  });

  test("always states the most rows", async () => {
    const { server, client } = await started({ q: DONE });
    for (const max of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
      expect(() => client.query({ sql: "q", max }, bounds())).toThrow(TypeError);
    }
    expect(server.requests).toEqual([]);
  });
});

test("two requests are out at once, and one more for what ends a statement", async () => {
  const held: ServerResponse[] = [];
  const hold: Handler = (_, response) => void held.push(response);
  const { server, client } = await started({ hold, stop: DONE });
  const work = [1, 2, 3].map(() => ask(client, "hold"));
  await until(() => held.length === 2);
  await client.queryForStop({ sql: "stop", max: 1 }, bounds());
  expect(server.executed()).toEqual(["hold", "hold", "stop"]);
  expect(server.sockets.dialled).toBe(3);
  for (let done = 0; done < 3; done++) {
    // oxlint-disable-next-line no-await-in-loop -- the answers go out one by one.
    await until(() => held.length > 0);
    held
      .shift()
      ?.writeHead(200, { "content-type": "application/json" })
      .end(DONE.body as string);
  }
  await Promise.all(work);
  expect(server.sockets.dialled).toBe(3);
});

describe("an answer that is none", () => {
  const cases: readonly (readonly [string, Answer, string, string])[] = [
    ["a page with status 200", page(200, "<html>"), "connection", "not one of the source code API"],
    [
      "an answer that says it is another type",
      { headers: { "content-type": "text/html" }, body: DONE.body },
      "connection",
      "not one of the source code API",
    ],
    ["JSON of another server", { body: { ok: true } }, "connection", "not one of the source code API"],
    ["401", page(401), "authentication", "refused the sign-in"],
    ["403", page(403), "permission", "refuses this path"],
    ["404", page(404), "config", "cannot use this namespace"],
    ["503", page(503), "database", "number of connections of its licence"],
    ["504", page(504), "timeout", "Server Response Timeout"],
    ["500", page(500, "words"), "database", "without a word (HTTP 500)"],
    ["418", page(418), "connection", "answered HTTP 418"],
    ["a redirect", { status: 302, headers: { location: "http://elsewhere/" } }, "connection", "not followed"],
  ];

  test.each(cases)("%s", async (_, answer, kind, words) => {
    const { client } = await started({ q: answer });
    const error = await failure(ask(client));
    expect(error.kind).toBe(kind as IrisError["kind"]);
    expect(error.message).toContain(words);
  });

  test("the root says what it is without a namespace", async () => {
    const { client } = await started({ root: page(404) });
    expect((await failure(client.root(bounds()))).message).toContain("Nothing answers at this path");
  });

  test("an error with a status of its own is told in its words", async () => {
    const { client } = await started({ q: { ...sqlError(-30, "Table 'X' not found"), status: 500 } });
    expect((await failure(ask(client))).message).toBe("Table 'X' not found (SQLCODE -30).");
  });

  test("one that is too large, one that ends early and one that never comes", async () => {
    const { client } = await started({
      large: { body: " ".repeat(1_100_000) },
      early: (_, response) => {
        response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
        response.write("{", () => response.destroy());
        return undefined;
      },
      never: () => undefined,
    });
    expect(await failure(ask(client, "large"))).toMatchObject({
      kind: "byte-budget-refusal",
      facts: { unsettled: true },
    });
    expect(await failure(ask(client, "early"))).toMatchObject({ kind: "connection", facts: { unsettled: true } });
    expect(await failure(ask(client, "never", { timeoutMs: 40 }))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
      facts: { unsettled: true },
    });
  });

  test("a root that is too large is refused at its own bound", async () => {
    const { client } = await started({ root: { body: " ".repeat(1_100_000) } });
    const error = await failure(client.root(bounds()));
    expect(error.kind).toBe("byte-budget-refusal");
    expect(error.message).toStartWith("The answer is larger than 1 MiB");
  });

  test("a change of the protocol is none, in either form of it", async () => {
    for (const more of ["", "Connection: Upgrade\r\nUpgrade: other\r\n"]) {
      const server = createServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () => socket.write(`HTTP/1.1 101 Switching Protocols\r\n${more}\r\n`));
      });
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its form.
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const connection = { host: "127.0.0.1", port, ...SIGN_IN };
      const client = createClient(readConnectionOptions({ connection }), passThroughEgress());
      closing.push(
        () => client.close(),
        () => void server.close(),
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const error = await failure(ask(client));
      expect(error).toMatchObject({ kind: "connection", facts: { unsettled: true } });
      expect(error.message).toContain("switched the connection to another protocol");
    }
  });

  test("a connection that is not there in time names where it was to go, and nothing was sent", async () => {
    const connection = { host: "localhost", port: 52_773, ...SIGN_IN };
    // A name that is never answered keeps the socket from connecting.
    const client = createClient(readConnectionOptions({ connection }), { lookup: () => () => {} });
    closing.push(() => client.close());
    const error = await failure(ask(client, "q", { timeoutMs: 40 }));
    expect(error.kind).toBe("connection");
    expect(error.message).toStartWith("No answer from localhost:52773");
    expect(error.facts.unsettled).not.toBe(true);
  });

  test("a time that is over sends nothing", async () => {
    const { server, client } = await started({ q: DONE });
    expect(await failure(ask(client, "q", { timeoutMs: 0 }))).toMatchObject({
      kind: "timeout",
      facts: { neverSent: true },
    });
    expect(server.requests).toEqual([]);
  });

  test("nothing listens", async () => {
    const { server, client } = await started({});
    await server.close();
    const error = await failure(ask(client));
    expect(error).toMatchObject({ kind: "connection", facts: { unsettled: false } });
    expect(error.message).toContain("Check Host, Port and the network path.");
  });

  test("a close ends what is out", async () => {
    let arrived = (): void => {};
    const waits = new Promise<void>((resolve) => (arrived = resolve));
    const { client } = await started({ q: () => void arrived() });
    const work = failure(ask(client));
    await waits;
    client.close();
    expect((await work).message).toBe("The connection was closed while the request was out.");
  });
});

test("an answer that repeats the credential is shown nowhere", async () => {
  const { client } = await started({
    cell: { columns: ["a VARCHAR(99)"], rows: [[`Basic ${BASIC}`]] },
    head: { columns: [`${BASIC} INTEGER`], rows: [] },
    words: sqlError(-1, `bad ${BASIC} and ${PASSWORD}`),
    root: { body: { result: { content: { version: BASIC } } } },
  });
  for (const work of [ask(client, "cell"), ask(client, "head"), ask(client, "words"), client.root(bounds())]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its answer.
    const { message } = await failure(work);
    expect(message).not.toContain(BASIC);
    expect(message).not.toContain(PASSWORD);
  }
});
