/** The one request the package sends, and what of an answer's head ends the read before a row. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { SparqlError } from "../../src/errors";
import { readQuery } from "../../src/gate";
import { N_TRIPLES, SPARQL_JSON } from "../helpers/answers";
import { BASIC, USER_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { type FakeEndpoint, fakeEndpoint, type Handler, html, json, plain } from "../helpers/fake-endpoint";

const ASKED = '{"head":{},"boolean":true}';
const open: { endpoint: FakeEndpoint; client: Client }[] = [];
afterEach(async () => {
  await Promise.all(
    open.splice(0).map(({ endpoint, client }) => {
      client.close();
      return endpoint.close();
    }),
  );
});

async function connected(handler: Handler, fields: Readonly<Record<string, string>> = {}) {
  const endpoint = await fakeEndpoint(handler);
  const connection = { host: "127.0.0.1", port: endpoint.port, apiPath: "/ds/query", ...fields };
  const client = createClient(readConnectionOptions({ connection: connection as never }), passThroughEgress());
  open.push({ endpoint, client });
  return { endpoint, client };
}

const bounds = (signal = new AbortController().signal) => ({ signal, callMs: 5_000 });
const sent = (client: Client, text = "ASK { }") => client.send(readQuery(text, false), bounds());

async function failure(work: Promise<unknown>): Promise<readonly [string, string]> {
  const error = (await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as SparqlError;
  return [error.kind, error.message];
}

describe("a query", () => {
  test("goes out as it stands in a form, to the path, for the one type of its form", async () => {
    const text = "# caf\u00e9 &=+%\r\nSELECT * { ?s ?p '\u{1F600}+ &' }";
    const { client, endpoint } = await connected(
      ({ headers }) => ({ headers: { "content-type": headers.accept }, body: "" }),
      { apiPath: "/a/b/?timeout=30s&infer=false", ...USER_FIELDS },
    );
    for (const [query, accept] of [
      [text, SPARQL_JSON],
      ["ASK { }", SPARQL_JSON],
      ["CONSTRUCT { ?s ?p ?o } { ?s ?p ?o }", N_TRIPLES],
      ["DESCRIBE <http://example.org/a>", N_TRIPLES],
    ] as const) {
      await (await sent(client, query)).rest();
      const request = endpoint.requests.at(-1);
      expect(request?.form).toEqual({ query, timeout: "30s", infer: "false" });
      expect(request?.headers.accept).toBe(accept);
    }
    const { method, url, headers } = endpoint.requests[0] ?? {};
    expect([method, url]).toEqual(["POST", "/a/b/"]);
    expect(headers?.["content-type"]).toStartWith("application/x-www-form-urlencoded");
    expect(headers?.authorization).toBe(`Basic ${BASIC}`);
    expect(headers?.["user-agent"]).toBe("LibreDB-Studio");
    expect(endpoint.requests.length).toBe(4);
  });

  test("has no sign-in and no parameter where the connection has none", async () => {
    const { client, endpoint } = await connected(json(ASKED));
    expect(await (await sent(client)).rest()).toBe(ASKED);
    expect(endpoint.requests[0]?.form).toEqual({ query: "ASK { }" });
    expect(endpoint.requests[0]?.headers.authorization).toBeUndefined();
    expect(client.statesTimeout).toBeFalse();
    expect((await connected(json(ASKED), { apiPath: "/a?timeout=5" })).client.statesTimeout).toBeTrue();
  });
});

describe("an answer", () => {
  test.each(["application/sparql-results+json; charset=utf-8", "Application/SPARQL-Results+JSON", undefined, ""])(
    "of the type %j is read",
    async (type) => {
      const { client } = await connected({ headers: { "content-type": type }, body: ASKED });
      expect(await (await sent(client)).rest()).toBe(ASKED);
    },
  );

  test.each([
    [html(200), "The address answers with a web page and no query results. Check Host, Port and Query path."],
    [plain(200, "ok"), "The address does not answer in the SPARQL protocol. Check Host, Port and Query path."],
    [
      { headers: { "content-type": N_TRIPLES }, body: "" },
      "The address does not answer in the SPARQL protocol. Check Host, Port and Query path.",
    ],
    [
      { status: 302, headers: { location: "http://example.org/other" } },
      "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host, Port and Query path.",
    ],
  ])("%j is none", async (handler, said) => {
    const { client, endpoint } = await connected(handler);
    expect(await failure(sent(client))).toEqual(["connection", said]);
    expect(endpoint.requests.length).toBe(1);
  });

  test("says that the server left rows out", async () => {
    const message = "RC...: Returning incomplete results.  Activity:  329.4K rnd";
    const { client } = await connected(json(ASKED, { "x-sql-message": message, "x-sparql-maxrows": "10000" }, 206));
    const { isPartial, whyPartial, mostRows } = await sent(client);
    expect({ isPartial, whyPartial, mostRows }).toEqual({
      isPartial: true,
      whyPartial: "RC...: Returning incomplete results.",
      mostRows: "10000",
    });
    const twice = await connected((_, response) => {
      response.writeHead(200, { "content-type": SPARQL_JSON, "x-sparql-maxrows": ["500", "200"] });
      response.end(ASKED);
      return undefined;
    });
    expect((await sent(twice.client)).mostRows).toBe("200");
    const whole = await sent((await connected(json(ASKED))).client);
    expect([whole.isPartial, whole.whyPartial, whole.mostRows]).toEqual([false, undefined, undefined]);
  });

  test("read whole is bounded, and so is a refusal, whose socket is free behind it", async () => {
    const endless: Handler = (_, response) => {
      const status = endpoint.requests.length === 1 ? 500 : 200;
      response.writeHead(status, { "content-type": status === 500 ? "text/plain" : SPARQL_JSON });
      const more = (): void => {
        while (!response.destroyed && response.write("x".repeat(65_536)));
        if (!response.destroyed) response.once("drain", more);
      };
      more();
      return undefined;
    };
    const { client, endpoint } = await connected(endless);
    const [kind, said] = await failure(sent(client));
    expect(kind).toBe("database");
    expect(said).toBe(`${"x".repeat(400)}...`);
    const answer = await sent(client);
    expect(await failure(answer.rest())).toEqual([
      "byte-budget-refusal",
      "The answer is larger than 4 MiB, the most this provider reads at once.",
    ]);
    endpoint.handler = json(ASKED);
    await Promise.all(Array.from({ length: 12 }, async () => (await sent(client)).rest()));
    expect(endpoint.sockets.dialled).toBeLessThanOrEqual(8);
  });

  test("that ends before its end broke off", async () => {
    const { client } = await connected((_, response) => {
      response.writeHead(200, { "content-type": SPARQL_JSON, "content-length": "100" });
      response.write("{", () => response.destroy());
      return undefined;
    });
    const [kind, said] = await failure(sent(client).then((answer) => answer.rest()));
    expect([kind, said]).toEqual([
      "database",
      "The server broke off its answer before its end. Narrow the query, or give it more time.",
    ]);
  });
});

test("a server that is not there, and a client that was closed", async () => {
  const { client, endpoint } = await connected(json(ASKED));
  await endpoint.close();
  const [kind, said] = await failure(sent(client));
  expect(kind).toBe("connection");
  expect(said).toContain("(ECONNREFUSED)");
  expect(said).toEndWith("Check Host, Port and the network path, and whether the port speaks TLS.");
  client.close();
  expect(await failure(sent(client))).toEqual(["connection", "The connection was closed while the query was out."]);
});
