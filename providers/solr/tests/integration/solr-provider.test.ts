/**
 * The served record against a server that answers what Solr 9.11.0 and 10.1.0 were captured to answer: each call Studio
 * makes, and what may never leave the package: a password, a write on a read-only connection, and a word of a server
 * that repeats what it was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { solrProviderImpl } from "../../src/provider";
import { refusalOf as refusalOfAnswer } from "../../src/refusals";
import type { SolrRequest } from "../../src/routes";
import { CAPTURES, type Captured, capturedAnswers, SERVERS, type ServerName } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, htmlAnswer, ok } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const CLOUD = "10.1.0 cloud";
const STANDALONE = "10.1.0 standalone";
const DENIED = htmlAnswer(403);
const kindOf = (name: ServerName) => (name.endsWith("cloud") ? "collection" : "core");
const versionOf = (name: ServerName) => name.split(" ")[0] as string;
type HandlerFunction = Extract<Handler, (...args: never[]) => unknown>;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(name: ServerName, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(name), ...changed }, { signIn: true });
  cleanups.push(() => server.close());
  return server;
}

async function session(name: ServerName, changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving(name);
  const record = served();
  const { handle, serverVersion } = await record.open(openContext(server.port, opening));
  for (const [route, handler] of Object.entries(changed)) server.answers.set(route, handler);
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object): Promise<unknown> =>
    record.objects?.tree?.(handle, request as never, callContext());
  const source = async (path: string, kind: string) =>
    record.objects?.source?.(handle, { path: [path], kind }, callContext());
  const panel = async (each: string) =>
    record.monitoring?.panel?.(handle, { panel: each } as never, callContext()) as Promise<unknown>;
  const execute = (statement: object, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(
      handle,
      { statement: JSON.stringify(statement), page: { limit: 501, offset: 0 }, ...rest },
      callContext(),
    );
  return { server, serverVersion, record, handle, tree, source, panel, execute, close };
}

const TYPES = { query: { collection: "types", query: "*:*", sort: "id asc", limit: 10 } };
const ALL = { query: { collection: "types", limit: 0 } };

/** A handler that never answers, and when the first request reached it. */
function stalling(): { readonly handler: Handler; readonly reached: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    reached: promise,
    handler: () => {
      resolve();
      return undefined;
    },
  };
}

describe("open", () => {
  test.each(SERVERS)("asks a %s server for its state, once, and nothing else", async (name) => {
    const { server, serverVersion, record, handle } = await session(name);
    expect(server.asked()).toEqual(["system"]);
    expect(serverVersion).toBe(versionOf(name));
    const mode = name.endsWith("cloud") ? "SolrCloud" : "standalone";
    expect((await record.health(handle, callContext())).description).toBe(`Solr ${versionOf(name)}, ${mode}`);
  });

  test("a user who may not read the state opens, and a wrong password does not", async () => {
    const narrow = await serving(STANDALONE, { system: DENIED, collections: DENIED, cores: DENIED });
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(narrow.port));
    expect(serverVersion).toBeUndefined();
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({
      cautions: [expect.objectContaining({ id: "not-listed" })],
    });
    await record.close(handle, callContext());

    const server = await serving(CLOUD);
    const wrong = served().open(openContext(server.port, { connection: { password: "other" } }));
    expect(await refusalOf(wrong)).toMatchObject({
      kind: "authentication",
      message: expect.stringContaining("The server refused the sign-in. Check User and Password"),
    });
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving(CLOUD);
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { host: "solr.example" } },
      { egress: null },
    ];
    for (const opening of openings) {
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.requests).toEqual([]);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const server = await serving(CLOUD);
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("an open that is stopped ends at once", async () => {
    const stop = new AbortController();
    const server = await serving(CLOUD, {
      system: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("the tree and the source", () => {
  test.each(SERVERS)("of a %s server", async (name) => {
    const kind = kindOf(name);
    const { tree, source } = await session(name);
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    const { objects } = (await tree({ action: "list", container: [], kind })) as { objects: object[] };
    expect(objects).toContainEqual({ path: ["types"], name: "types", kind });
    const { counts } = (await tree({ action: "count", container: [] })) as { counts: Record<string, object> };
    expect(counts[kind]).toEqual({ count: objects.length });
    const { detail } = (await tree({ action: "describe", path: ["types"], kind })) as {
      detail: { columns: { name: string; type: string; projectable?: boolean }[] };
    };
    const column = (wanted: string) => detail.columns.find(({ name: each }) => each === wanted);
    expect(detail.columns[0]).toMatchObject({ name: "id", isPrimary: true });
    expect(column("big_l")).toMatchObject({ type: "plong" });
    expect(column("many_ss")).toMatchObject({ type: "strings[]" });
    expect(column("hidden")).toMatchObject({ projectable: false });
    const parts = (await source("types", kind))?.parts.map(({ id }) => id);
    expect(parts).toEqual(["schema", kind === "core" ? "status" : "state"]);
  });

  test("an alias, and every description at once", async () => {
    const { tree, source, server } = await session(CLOUD);
    const schema = server.answers.get("schema") as HandlerFunction;
    server.answers.set("schema", (request, response) => schema({ ...request, name: "types" }, response));
    expect((await source("both", "alias"))?.parts[0]).toMatchObject({
      id: "definition",
      text: JSON.stringify({ name: "both", collections: ["products", "types"], properties: {} }, null, 2),
    });
    // The capture holds the fields of `types` alone: `private` is closed, and `products` is gone.
    server.answers.set("uniqueKey", ({ name }) => (name === "private" ? DENIED : ok({ uniqueKey: "id" })));
    const fields = server.answers.get("fields") as HandlerFunction;
    server.answers.set("fields", (request, response) =>
      request.name === "types" ? fields(request, response) : request.name === "private" ? DENIED : htmlAnswer(404),
    );
    const { details } = (await tree({ action: "describeMany", container: [], kind: "collection" })) as {
      details: { path: string[] }[];
    };
    expect(details.map(({ path }) => path)).toEqual([["types"]]);
  });
});

describe("the console", () => {
  test.each(SERVERS)("reads the documents of a %s server", async (name) => {
    const { execute } = await session(name);
    const answer = await execute(TYPES);
    const rows = await rowsOf(answer);
    expect(rows.map(({ id }) => id)).toEqual(["c1", "c2", "cv", "full", "parent", "sparse"]);
    const full = rows[3] as Record<string, unknown>;
    expect(full).toMatchObject({ big_l: "9007199254740993", neg_l: "-9223372036854775808", d_d: 0.1, blob: "AAH/" });
    expect(full.longs_ls).toEqual([1, "9007199254740993"]);
    expect(Object.getOwnPropertyDescriptor(full, "__proto__")?.value).toBe("p");
    expect([...(answer.results[0]?.jsonTexts ?? [])].map(({ text }) => text)).toEqual(["[1,9007199254740993]"]);
    expect(answer.warnings).toEqual([]);
  });

  test.each(SERVERS)("reads children, highlighting and facets of a %s server", async (name) => {
    const { execute } = await session(name);
    const children = await execute({
      query: { collection: "types", query: "id:parent", fields: "*,[child]", limit: 1 },
    });
    expect(await rowsOf(children)).toMatchObject([{ chapters: [{ big_l: "9007199254740993" }, { id: "c2" }] }]);
    const params = { hl: true, "hl.fl": "title" };
    const found = await execute({
      query: { collection: "types", query: "title:type", fields: ["id", "title"], params, limit: 1 },
    });
    expect(await rowsOf(found)).toEqual([
      { id: "full", title: "Every type", "[highlighting]": { title: ["Every <em>type</em>"] } },
    ]);
    const { request = "" } = CAPTURES[name].answers.find(({ request: body }) => body?.includes("facet")) as Captured;
    const { query, facet } = JSON.parse(request) as object as { query: string; facet: object };
    const rows = await rowsOf(await execute({ query: { collection: "products", query, facet } }));
    expect(rows).toContainEqual({ "[facet]": "top", value: 99.5 });
    expect(rows).toContainEqual({ "[facet]": "categories", "[part]": "numBuckets", count: 4 });
    expect(rows).toContainEqual({ "[facet]": "prices", "[part]": "after", count: 0 });
  });

  test("a page and the next one, each with one search", async () => {
    const { execute, server } = await session(CLOUD);
    const docs = Array.from({ length: 1_200 }, (_, at) => ({ id: `d${at}` }));
    server.answers.set("uniqueKey", ok({ uniqueKey: "id" }));
    server.answers.set("select", ({ text }) => {
      const { limit, params } = JSON.parse(text) as { limit: number; params: { cursorMark: string } };
      const from = params.cursorMark === "*" ? 0 : Number(params.cursorMark);
      const found = docs.slice(from, from + limit);
      const nextCursorMark = found.length === 0 ? params.cursorMark : String(from + found.length);
      return ok({ response: { numFound: docs.length, docs: found }, nextCursorMark });
    });
    const ids = [];
    for (const offset of [0, 500, 1_000]) {
      const answer = await execute({ query: { collection: "products" } }, { page: { limit: 500, offset } });
      ids.push(...(await rowsOf(answer)).map(({ id }) => id));
    }
    expect(ids).toEqual(docs.map(({ id }) => id));
    expect(server.asked()).toEqual(["system", "uniqueKey", "select", "select", "select"]);
    const gone = await refusalOf(
      execute({ query: { collection: "products", query: "a:1" } }, { page: { limit: 500, offset: 500 } }),
    );
    expect(gone).toMatchObject({ kind: "offset-unsupported" });
  });

  test("a later page that fails is told as a call's failure is", async () => {
    const { execute, server } = await session(CLOUD);
    server.answers.set("uniqueKey", ok({ uniqueKey: "id" }));
    server.answers.set("select", ok({ response: { docs: [{ id: "a" }] }, nextCursorMark: "x" }));
    const { results } = await execute({ query: { collection: "products" } });
    const pull = () => results[0]!.next({ maxRows: 100, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toEqual([["a"]]);
    server.answers.set("select", errorAnswer(400, "Unable to parse 'cursorMark'"));
    expect((await refusalOf(pull())).kind).toBe("query");
    await results[0]!.close();
  });

  test.each(SERVERS)("a write on a %s server is one request", async (name) => {
    const { execute, server } = await session(name);
    const add = await execute({ add: { collection: "types", docs: [{ id: "written" }], commit: true } });
    expect(await rowsOf(add)).toEqual([{ Result: "Accepted", Documents: 1 }]);
    const gone = await execute({ delete: { collection: "types", ids: ["written"], commit: true } });
    expect(await rowsOf(gone)).toEqual([{ Result: "Accepted", Documents: 1 }]);
    expect(server.asked()).toEqual(["system", "update", "update"]);
  });

  const WRITES = [
    { add: { collection: "types", docs: [{ id: "a" }] } },
    { delete: { collection: "types", ids: ["a"] } },
    { delete: { collection: "types", query: "*:*" } },
    { commit: { collection: "types" } },
  ];

  test("no write is sent on a read-only connection, and a read is", async () => {
    const { execute, server } = await session(CLOUD, {}, { policy: { refuseWrites: true } });
    for (const statement of WRITES) {
      expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    }
    expect(server.asked()).toEqual(["system"]);
    expect(await rowsOf(await execute(TYPES))).toHaveLength(6);
  });

  test("nor is one on a read-only open of Studio's, asked of the package itself", async () => {
    const server = await serving(CLOUD);
    const impl = solrProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    const statement = JSON.stringify(WRITES[0]);
    const refused = await refusalOf(
      impl.console!.execute!(handle, { statement, page: { unlimited: true } }, callContext()),
    );
    expect(refused.kind).toBe("refused-before-send");
    await impl.close(handle, callContext());
    expect(server.asked()).toEqual(["system"]);
  });

  test("a write on a closed session was not carried out, and does not say it may have been", async () => {
    const { record, handle, close } = await session(CLOUD);
    await close();
    const request = { statement: JSON.stringify(WRITES[0]), page: { unlimited: true } } as const;
    const refused = await refusalOf(record.console.execute(handle, request, callContext()));
    expect(refused.message).not.toContain("may have been");
  });
});

describe("a cancel", () => {
  test("ends its own run and no other, and asks the server for nothing", async () => {
    for (const name of [CLOUD, STANDALONE] as const) {
      const { handler, reached } = stalling();
      /* oxlint-disable no-await-in-loop -- one server after the other, so a failure names it. */
      const { execute, record, handle, server } = await session(name, { select: handler });
      const run = refusalOf(execute(ALL, { runId: "run-1" }));
      await reached;
      const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
      expect(await cancel("run-2")).toEqual({ cancelled: false });
      expect((await refusalOf(execute(ALL, { runId: "run-1" }))).kind).toBe("refused-before-send");
      expect(await cancel("run-1")).toEqual({ cancelled: true });
      expect((await run).kind).toBe("cancelled");
      expect(await cancel("run-1")).toEqual({ cancelled: false });
      expect(server.asked()).toEqual(["system", "select"]);
      /* oxlint-enable no-await-in-loop */
    }
  });

  test("is not prepared for in a search, which names its time limit and nothing of itself", async () => {
    const { execute, server } = await session(CLOUD);
    await execute(TYPES, { runId: "run-1" });
    const params = server.requests.find(({ route }) => route === "select")?.params ?? {};
    expect(Object.keys(params).toSorted()).toEqual(["echoParams", "expandMacros", "indent", "timeAllowed", "wt"]);
  });
});

describe("a call's end", () => {
  test("is the statement timeout, its deadline or its session", async () => {
    const { handler } = stalling();
    const late = await session(CLOUD, { select: handler }, { statementTimeoutMs: 100 });
    expect((await refusalOf(late.execute(ALL))).kind).toBe("timeout");

    const { record, handle } = await session(CLOUD, { select: handler });
    const started = performance.now();
    const request = { statement: JSON.stringify(ALL), page: { unlimited: true } } as const;
    expect((await refusalOf(record.console.execute(handle, request, callContext({ deadlineMs: 200 })))).kind).toBe(
      "timeout",
    );
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(CLOUD, { select: held.handler });
    const run = refusalOf(closed.execute(ALL));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("opens no socket for the requests that were waiting for one", async () => {
    const server = await serving(CLOUD, { select: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: JSON.stringify(ALL), page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own request, and the four that may be out at once.
    while (server.requests.length < 5) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

describe("the panels and the check", () => {
  test.each(SERVERS)("of a %s server", async (name) => {
    const { record, handle, panel, server } = await session(name);
    const cloud = kindOf(name) === "collection";
    if (cloud) {
      const size = server.answers.get("collectionSize") as HandlerFunction;
      // One collection was captured: each of the others has its size, under its own name.
      server.answers.set("collectionSize", (request, response) => {
        const answer = size({ ...request, name: "products" }, response) as { body: string };
        return { body: answer.body.replace('"products":', `"${request.name}":`) };
      });
      server.answers.set("select", ok({ response: { numFound: 5_000, docs: [] } }));
    }
    const { overview } = (await panel("overview")) as { overview: Record<string, unknown> };
    expect(overview).toMatchObject({ version: versionOf(name), tableCount: cloud ? 3 : 2, maxConnections: 0 });
    expect(overview.databaseSizeBytes).toBeGreaterThan(10_000);
    const { tables } = (await panel("tables")) as { tables: Record<string, unknown>[] };
    const products = tables.find(({ tableName }) => tableName === "products");
    expect(products).toMatchObject({ rowCount: 5_000 });
    expect(products?.totalSizeBytes).toBeGreaterThan(10_000);
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
    // What the state holds beside the named figures: the command line, the paths and the ZooKeeper's address.
    expect(JSON.stringify([overview, tables])).not.toMatch(/STOP|var\/solr|zkHost|192\.0\.2\.1/);
  });

  test("another panel is not served", async () => {
    const { panel } = await session(CLOUD);
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

const REFUSALS = SERVERS.flatMap((name) =>
  Object.entries(CAPTURES[name].refusals as Readonly<Record<string, Captured>>).map(
    ([what, captured]) => [name, what, captured] as const,
  ),
);
const KINDS: Readonly<Record<number, string>> = {
  400: "query",
  401: "authentication",
  403: "permission",
  404: "query",
};

test.each(REFUSALS)("%s refuses %s in one short sentence", (_name, _what, { route, name, status, type, body }) => {
  const parsed = type.includes("json") ? (JSON.parse(body) as object) : undefined;
  const request = { route, ...(name === undefined ? {} : { name }) } as SolrRequest;
  const error = refusalOfAnswer(status, parsed as never, { request, basePath: "/solr", secretForms: [] });
  expect(error.kind).toBe(KINDS[status] as never);
  expect(error.message.length).toBeLessThan(500);
  expect(error.message).not.toMatch(/<html|org\.apache|java\.|\tat /);
});

test("a password is in nothing that is answered or refused, when a server repeats it in every error", async () => {
  const forms = [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64"), BASIC];
  const routes = [...Object.keys(capturedAnswers(CLOUD)), ...Object.keys(capturedAnswers(STANDALONE))];
  for (const status of [400, 401, 403, 404, 409, 500, 503]) {
    const repeating = errorAnswer(status, `sent ${forms.join(" and ")}`);
    const changed = Object.fromEntries(routes.map((route) => [route, repeating]));
    const { record, handle, tree, source, panel, execute, server, close } = await session(CLOUD, changed);
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "list", container: [], kind: "collection" }),
      () => tree({ action: "describe", path: ["types"], kind: "collection" }),
      () => source("types", "collection"),
      () => execute(ALL),
      () => execute({ query: { collection: "types" } }),
      () => execute({ commit: { collection: "types" } }),
      () => record.health(handle, callContext()),
      () => panel("overview"),
      () => panel("tables"),
      () => record.testConnection?.check?.(handle, callContext()),
    ];
    const seen: string[] = [];
    for (const call of calls) {
      const said = await Promise.resolve(call()).catch((error: unknown) => {
        const { message, stack, cause } = error as Error;
        return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
      });
      seen.push(JSON.stringify(said));
    }
    const text = seen.join("\n");
    expect(server.requests.length).toBeGreaterThan(calls.length);
    for (const form of forms) expect(text).not.toContain(form);
    await close();
  }
});

test.each([
  ["that repeats the password", `11.${PASSWORD}`, "withheld"],
  ["longer than a text of the server may be", "1".repeat(65_537), "left out"],
])("a version %s is shown nowhere", async (_what, version, said) => {
  const system = ok({ mode: "std", lucene: { "solr-spec-version": version } });
  const server = await serving(STANDALONE, { system });
  const record = served();
  const { handle, serverVersion } = await record.open(openContext(server.port));
  cleanups.push(() => record.close(handle, callContext()));
  const health = await record.health(handle, callContext());
  const overview = await record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext());
  const cautions = await record.testConnection?.check?.(handle, callContext());
  for (const answer of [serverVersion, health, overview, cautions]) {
    const shown = JSON.stringify(answer);
    expect(shown).toContain(said);
    expect(shown).not.toContain(version);
  }
});
