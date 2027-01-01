/**
 * The served record against a server that answers as a SPARQL endpoint does: each call Studio makes, how many requests
 * it takes, and what may never leave the package: a password, and a word of a server that repeats it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { selected, text, typed, uri } from "../helpers/answers";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import { type FakeEndpoint, fakeEndpoint, type Handler, html, json, plain, triples } from "../helpers/fake-endpoint";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const EX = "http://example.org/";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Answers the package's own queries and a few of a user's. */
const knowledge: Handler = ({ query }) => {
  if (query.startsWith("ASK")) return json('{"head":{},"boolean":true}');
  if (query.startsWith("CONSTRUCT"))
    return triples(`<${EX}a> <${EX}p> "1"^^<http://www.w3.org/2001/XMLSchema#int> .\n`);
  if (query.startsWith("SELECT DISTINCT ?g")) return json(selected(["g"], [{ g: uri(`${EX}g`) }]));
  if (query.startsWith("SELECT ?c"))
    return json(selected(["c", "n"], [{ c: uri(`${EX}C`), n: typed("2", "integer") }]));
  if (query.startsWith("SELECT ?p ?t")) return json(selected(["p", "t"], [{ p: uri(`${EX}p`), t: text("IRI") }]));
  return json(selected(["s", "n"], [{ s: uri(`${EX}a`), n: typed("1", "integer") }, { s: uri(`${EX}b`) }]));
};

async function serving(handler: Handler = knowledge, signIn = true): Promise<FakeEndpoint> {
  const endpoint = await fakeEndpoint(handler, { signIn });
  cleanups.push(() => endpoint.close());
  return endpoint;
}

const withPath = (opening: Opening = {}): Opening => ({
  ...opening,
  connection: { apiPath: "/ds/query", ...opening.connection },
});

/** An open session, whose server answers the open and then as `handler` does, and has counted nothing yet. */
async function session(handler: Handler = knowledge, opening: Opening = {}, signIn = true) {
  let isOpened = false;
  const endpoint = await serving((...request) => {
    const answering = isOpened ? handler : knowledge;
    return typeof answering === "function" ? answering(...request) : answering;
  }, signIn);
  const record = served();
  const { handle } = await record.open(openContext(endpoint.port, withPath(opening)));
  isOpened = true;
  endpoint.requests.length = 0;
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object): Promise<unknown> =>
    record.objects?.tree?.(handle, request as never, callContext());
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext());
  const health = () => record.health(handle, callContext());
  return { endpoint, record, handle, tree, execute, health, close };
}

describe("open", () => {
  test("asks the server once, signed in, and so does the health", async () => {
    const endpoint = await serving();
    const record = served();
    const { handle } = await record.open(openContext(endpoint.port, withPath()));
    const asked = ["ASK { }", `Basic ${BASIC}`];
    const requests = () => endpoint.requests.map(({ query, headers }) => [query, headers.authorization]);
    expect(requests()).toEqual([asked]);
    const health = await record.health(handle, callContext());
    expect(health).toMatchObject({ description: "SPARQL endpoint", databaseSize: "N/A" });
    expect(requests()).toEqual([asked, asked]);
    await record.close(handle, callContext());
  });

  test("a refused connection sends nothing", async () => {
    const endpoint = await serving();
    const openings: Opening[] = [
      withPath({ connection: { password: "" } }),
      withPath({ connection: { apiPath: "" } }),
      withPath({ connection: { apiPath: "/a?query=x" } }),
      withPath({ connection: { host: "kb.example" } }),
      withPath({ egress: null }),
    ];
    for (const opening of openings) {
      expect((await refusalOf(served().open(openContext(endpoint.port, opening)))).kind).toBe("config");
    }
    expect(endpoint.sockets.dialled).toBe(0);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const refusal = new Error("Studio refuses this address");
    const endpoint = await serving();
    const work = served().open(openContext(endpoint.port, withPath({ egress: throwingEgress(refusal) })));
    expect((await refusalOf(work)).message).toBe(refusal.message);
    expect(endpoint.requests).toEqual([]);
  });
});

describe("an open the server refuses", () => {
  test.each([
    [{ connection: { password: "other" } }, knowledge, "authentication", "The server refused the user name"],
    [{ connection: { user: "", password: TOKEN } }, knowledge, "authentication", "The server refused the user name"],
    [{ connection: { user: "", password: "" } }, knowledge, "authentication", "The server asks for a sign-in"],
    [{}, plain(404, ""), "connection", "The address does not take a query. Check Query path"],
    [{}, html(200), "connection", "The address answers with a web page and no query results."],
    [{}, plain(200, "ok"), "connection", "The address does not answer in the SPARQL protocol."],
    [{}, json("{}"), "connection", "The address does not answer in the SPARQL protocol."],
    [{}, plain(403, `no ${PASSWORD}`), "permission", "(the server's text was withheld"],
  ] as const)("%j says what is wrong", async (opening, handler, kind, said) => {
    const endpoint = await serving(handler);
    const refused = await refusalOf(served().open(openContext(endpoint.port, withPath(opening))));
    expect(refused.kind).toBe(kind);
    expect(refused.message).toContain(said);
    for (const secret of [PASSWORD, TOKEN, BASIC]) expect(refused.message).not.toContain(secret);
    while (endpoint.sockets.open > 0) await Bun.sleep(5);
  });

  test("is told after 10 seconds at most, or the connection's own time", async () => {
    const endpoint = await serving(() => undefined);
    const work = served().open(openContext(endpoint.port, withPath({ statementTimeoutMs: 1_000 })));
    expect(await refusalOf(work)).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
  }, 20_000);
});

describe("the tree", () => {
  test("lists, counts and describes with one query for each step a user takes", async () => {
    const { endpoint, tree } = await session();
    const graph = { path: [`${EX}g`], name: `${EX}g`, level: 0 };
    expect(await tree({ action: "containers" })).toEqual({
      containers: [{ path: ["Default graph"], name: "Default graph", level: 0, isSessionDefault: true }, graph],
    });
    expect(endpoint.requests.length).toBe(1);
    const path = [`${EX}g`, `${EX}C`];
    expect(await tree({ action: "count", container: graph.path })).toEqual({ counts: { class: { count: 1 } } });
    expect(await tree({ action: "list", container: graph.path, kind: "class" })).toEqual({
      objects: [{ path, name: `${EX}C`, kind: "class", rowCount: 2 }],
    });
    expect(endpoint.requests.length).toBe(2);
    expect(await tree({ action: "describe", path, kind: "class" })).toMatchObject({
      detail: { columns: [{ name: `${EX}p`, type: "IRI" }] },
    });
    expect(endpoint.requests.length).toBe(3);
    expect(await tree({ action: "describeMany", container: graph.path, kind: "class" })).toMatchObject({
      details: [{ path }],
    });
  });

  test("names the server's own limits", async () => {
    const { tree } = await session(({ query }) =>
      query.startsWith("SELECT DISTINCT")
        ? plain(503, "Query timed out")
        : json(selected(["c", "n"], []), { "x-sparql-maxrows": "1" }),
    );
    expect(await tree({ action: "containers" })).toMatchObject({
      containers: [{ name: "Default graph (the named graphs could not be listed)" }],
    });
    expect(await tree({ action: "count", container: ["Default graph"] })).toMatchObject({
      counts: { class: { count: 0, sampledFrom: expect.stringContaining("a part of this graph") } },
    });
  });

  test("hands any other refusal on as it is", async () => {
    const { tree } = await session(plain(403, "Not for you"));
    const refused = await refusalOf(tree({ action: "describe", path: ["Default graph", `${EX}C`], kind: "class" }));
    expect(refused.kind).toBe("permission");
    expect(refused.message).not.toContain("Write the query yourself");
  });

  test("gives a query of its own the time of the call and says how to get more", async () => {
    const { tree } = await session(() => undefined, { statementTimeoutMs: 1_000 });
    const refused = await refusalOf(tree({ action: "describe", path: ["Default graph", `${EX}C`], kind: "class" }));
    expect(refused).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second. Write the query yourself to give it more time.",
    });
  }, 20_000);
});

describe("the editor", () => {
  test("reads each form, and a second page is the query again", async () => {
    const { endpoint, execute } = await session();
    const query = "SELECT ?s ?n { ?s ?p ?n }";
    expect(await rowsOf(await execute(query))).toEqual([
      { s: `${EX}a`, n: 1 },
      { s: `${EX}b`, n: null },
    ]);
    const second = await execute(query, { page: { offset: 1, limit: 10 } });
    expect(second.pageApplied).toBeTrue();
    expect(await rowsOf(second)).toEqual([{ s: `${EX}b`, n: null }]);
    expect(endpoint.requests.map((each) => each.query)).toEqual([query, query]);
    expect(await rowsOf(await execute("ASK { ?s ?p ?o }"))).toEqual([{ answer: true }]);
    expect(await rowsOf(await execute("CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }"))).toEqual([
      { subject: `${EX}a`, predicate: `${EX}p`, object: 1, type: "http://www.w3.org/2001/XMLSchema#int" },
    ]);
  });

  test("an update is not sent, and SERVICE by neither kind of read-only connection", async () => {
    const { endpoint, execute } = await session();
    expect(await refusalOf(execute("INSERT DATA { <urn:a> <urn:b> 1 }"))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "This provider reads only, so INSERT is not sent. Write SELECT, ASK, CONSTRUCT or DESCRIBE. Nothing was sent.",
    });
    const service = `SELECT * { SERVICE <${EX}sparql> { ?s ?p ?o } }`;
    for (const policy of [{ readOnly: true, sendsStatements: false }, { refuseWrites: true }]) {
      const readOnly = await session(knowledge, { policy });
      expect((await refusalOf(readOnly.execute(service))).message).toStartWith("A read-only connection does not send");
      expect(readOnly.endpoint.requests).toEqual([]);
    }
    await rowsOf(await execute(service));
    expect(endpoint.requests.length).toBe(1);
  });

  test("a failure behind the first rows is the SDK's too", async () => {
    const { execute } = await session(
      json(`${selected(["s"], [{ s: uri("urn:a") }, { s: uri("urn:b") }]).slice(0, -3)}, Stopped`),
    );
    const refused = await refusalOf(execute("SELECT * { ?s ?p ?o }").then(rowsOf));
    expect(refused).toMatchObject({ kind: "database", message: "The server broke off its answer: Stopped" });
  });

  test("a cancel names a run", async () => {
    const { endpoint, record, handle, execute } = await session(() => undefined);
    const failed = refusalOf(execute("SELECT * { ?s ?p ?o }", { runId: "r" }));
    while (endpoint.requests.length === 0) await Bun.sleep(5);
    expect(await record.console.cancel?.(handle, { runId: "other" } as never, callContext())).toEqual({
      cancelled: false,
    });
    expect(await record.console.cancel?.(handle, { runId: "r" } as never, callContext())).toEqual({ cancelled: false });
    expect(await failed).toMatchObject({ kind: "cancelled", message: expect.stringContaining("may still be working") });
  });
});

test("a close ends what is out", async () => {
  const { endpoint, close, execute } = await session(() => undefined);
  const failed = refusalOf(execute("SELECT * { ?s ?p ?o }"));
  while (endpoint.requests.length === 0) await Bun.sleep(5);
  await close();
  expect(await failed).toMatchObject({ kind: "connection" });
});
