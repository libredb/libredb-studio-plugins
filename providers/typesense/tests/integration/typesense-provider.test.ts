/**
 * The served record against a server that answers what Typesense 29.1 and 30.2 were captured to answer: each call
 * Studio makes, what ends one, and what may never happen: a request that is no read, and the key in anything told.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { capturedAnswers, capturedRefusal, VERSIONS } from "../helpers/captures";
import { KEY } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, found, type Handler, searchesOf } from "../helpers/fake-server";
import { callContext, type CallOptions, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const NEWEST = VERSIONS.at(-1) ?? "30.2";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(version = NEWEST, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(version), ...changed });
  cleanups.push(() => server.close());
  return server;
}

async function session(version = NEWEST, changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving(version);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  for (const [target, answer] of Object.entries(changed)) server.answers.set(target, answer);
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object): Promise<unknown> =>
    record.objects?.tree?.(handle, request as never, callContext());
  const source = async (path: readonly string[], kind = "collection") =>
    record.objects?.source?.(handle, { path, kind }, callContext());
  const panel = async (name: string) =>
    record.monitoring?.panel?.(handle, { panel: name } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}, options: CallOptions = {}) =>
    record.console.execute(handle, { statement, page: { limit: 500, offset: 0 }, ...rest }, callContext(options));
  const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
  return { server, record, handle, tree, source, panel, execute, cancel, close };
}

const READ = '{"search": {"collection": "types", "q": "*"}}';
const FEW = '{"search": {"collection": "types", "q": "every", "query_by": "s", "limit": 3}}';
const FACETS = '{"search": {"collection": "orders", "q": "*", "facet_by": "region,amount", "max_facet_values": 2}}';
const SEARCHES = "POST /multi_search";
const OPENED = ["GET /health", "GET /debug"];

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
  test("asks for the health and the version, with the key", async () => {
    const { server } = await session();
    expect(server.asked()).toEqual(OPENED);
    for (const { headers } of server.requests) expect(headers["x-typesense-api-key"]).toBe(KEY);
  });

  test("a server asked without a key says that none was set, where it asks for one", async () => {
    const { status, body } = capturedRefusal(NEWEST, "no key");
    const every = Object.fromEntries(Object.keys(capturedAnswers(NEWEST)).map((target) => [target, { status, body }]));
    const server = await serving(NEWEST, { ...every, "GET /health": { body: { ok: true } } });
    const refused = await refusalOf(served().open(openContext(server.port, { connection: { password: "" } })));
    expect(refused).toEqual({
      kind: "authentication",
      message: "No API key is set, and the server asks for one.",
    });
    for (const { headers } of server.requests) expect(headers).not.toHaveProperty("x-typesense-api-key");
  });

  test.each(VERSIONS)("a wrong key fails it, and its sockets are closed: %s", async (version) => {
    const { status, body } = capturedRefusal(version, "a wrong key");
    const every = Object.fromEntries(Object.keys(capturedAnswers(version)).map((target) => [target, { status, body }]));
    const server = await serving(version, { ...every, "GET /health": { body: { ok: true } } });
    const refused = await refusalOf(served().open(openContext(server.port)));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).toContain("The server refused the API key");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("its requests take ten seconds together, whatever more the call allows", async () => {
    const server = await serving();
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const record = served();
      const { handle } = await record.open(openContext(server.port, { deadlineMs: 120_000 }));
      await record.close(handle, callContext());
      const given = timeout.mock.calls.map(([ms]) => ms);
      expect(given).toHaveLength(2);
      for (const ms of given) expect(ms).toBeWithin(9_000, 10_001);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving();
    const openings: readonly Opening[] = [
      { connection: { host: "typesense.example" } },
      { connection: { password: "a\nb" } },
      { egress: null },
    ];
    for (const opening of openings) {
      // oxlint-disable-next-line no-await-in-loop -- one connection at a time, so a failure names its own.
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.sockets.dialled).toBe(0);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const server = await serving();
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("an open that is stopped ends at once", async () => {
    const stop = new AbortController();
    const server = await serving(NEWEST, { [OPENED[0] as string]: () => void stop.abort() as undefined });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe.each(VERSIONS)("Typesense %s", (version) => {
  test("the collections, their descriptions and a source", async () => {
    const { tree, source } = await session(version);
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toMatchObject({
      counts: { collection: { count: 10 }, alias: { count: 2 } },
    });
    const { objects } = (await tree({ action: "list", container: [], kind: "alias" })) as {
      objects: { name: string }[];
    };
    expect(objects.map(({ name }) => name)).toEqual(["all orders", "dangling"]);
    const { detail } = (await tree({ action: "describe", path: ["orders"], kind: "collection" })) as {
      detail: { columns: { name: string }[] };
    };
    expect(detail.columns.map(({ name }) => name)).toEqual(["id", "name", "region", "amount", "n"]);
    const all = (await tree({ action: "describeMany", container: [], kind: "collection" })) as { details: object[] };
    expect(all.details).toHaveLength(10);
    expect((await source(["orders"]))?.parts[0]?.id).toBe("schema");
    expect((await source(["0"], "key"))?.parts).toHaveLength(1);
  });

  test("documents with every digit, a search and its facets", async () => {
    const { execute, server } = await session(version);
    const [, first] = await rowsOf(await execute(READ, { page: { limit: 500, offset: 0 } }));
    expect(first).toMatchObject({
      id: "1",
      i64: "9007199254740993",
      least: "-9223372036854775808",
      most: "18446744073709551615",
      free: { a: { b: "9007199254740993" } },
      sa: ["a", "b"],
    });
    const [hit] = await rowsOf(await execute(FEW));
    expect(hit).toMatchObject({ id: "1", _highlight: { s: { snippet: "<mark>Every</mark> type" } } });
    expect(hit?._text_match).toBeDefined();
    expect(await rowsOf(await execute(FACETS))).toHaveLength(5);
    expect(server.asked().slice(OPENED.length)).toEqual([SEARCHES, SEARCHES, SEARCHES]);
  });

  test("health, the panels and the check", async () => {
    const { record, handle, panel } = await session(version);
    expect((await record.health(handle, callContext())).description).toBe(`Typesense ${version}`);
    expect(await panel("overview")).toMatchObject({ overview: { version, tableCount: 10 } });
    expect(await panel("tables")).toMatchObject({ tables: { length: 10 } });
    const check = await record.testConnection?.check?.(handle, callContext());
    expect(check?.cautions.map(({ id }) => id)).toEqual(["admin-key"]);
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });

  test("a key without the action is told of what it lacks, whatever is asked", async () => {
    const { status, body } = capturedRefusal(version, "a key without the action");
    const opened = await session(version);
    const { tree, source, panel, execute, record, handle, server } = opened;
    const calls = [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "describe", path: ["orders"], kind: "collection" }),
      () => source(["orders"]),
      () => execute(READ),
      () => record.health(handle, callContext()),
      () => panel("overview"),
      () => panel("tables"),
      () => record.testConnection?.check?.(handle, callContext()),
    ];
    const kinds = new Set<unknown>();
    for (const target of Object.keys(capturedAnswers(version))) {
      const before = server.answers.get(target) as Handler;
      server.answers.set(target, { status, body });
      for (const call of calls) {
        // oxlint-disable-next-line no-await-in-loop -- one call at a time, with one target refused.
        const said = await Promise.resolve(call()).then(
          () => "answered",
          (error: Error) => refusalOf(Promise.reject(error)),
        );
        kinds.add(typeof said === "string" ? said : said.kind);
        if (typeof said !== "string") expect(said.message).toMatch(/^This key may not /);
      }
      server.answers.set(target, before);
    }
    expect(kinds).toEqual(new Set(["answered", "permission"]));
  });
});

test("every call of it sends reads, and a search is the only one with a body", async () => {
  const { tree, source, panel, execute, record, handle, server } = await session();
  for (const kind of ["collection", "alias", "synonym_set", "curation_set", "preset", "stopwords", "key"]) {
    // oxlint-disable-next-line no-await-in-loop -- one kind at a time.
    await tree({ action: "list", container: [], kind });
  }
  await source(["shop"]);
  await rowsOf(await execute(READ));
  await panel("overview");
  await record.health(handle, callContext());
  await record.testConnection?.check?.(handle, callContext());
  for (const statement of ['{"delete": {"collection": "types"}}', '{"search": {"collection": "types"}, "drop": 1}']) {
    // oxlint-disable-next-line no-await-in-loop -- one text at a time.
    expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  const written = server.requests.filter(({ target, text }) => !target.startsWith("GET ") || text !== "");
  expect(new Set(written.map(({ target }) => target))).toEqual(new Set([SEARCHES]));
});

describe("a result of many pages", () => {
  const all = Array.from({ length: 1_200 }, (_, at) => ({ id: String(at) }));
  /** The windows of each search of the request, as the server answers them. */
  const windowed: Handler = ({ body }) => ({
    body: {
      results: (body as { searches: { offset: number; limit: number }[] }).searches.map(({ offset, limit }) => ({
        found: all.length,
        hits: all.slice(offset, offset + limit).map((document) => ({ document })),
      })),
    },
  });

  test("goes on behind the last row, one request for a page", async () => {
    const { execute, server } = await session(NEWEST, { [SEARCHES]: windowed });
    const ids: unknown[] = [];
    for (let offset = 0; offset < 1_200; offset += 500) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const rows = await rowsOf(await execute(READ, { page: { limit: 501, offset } }));
      ids.push(...rows.slice(0, 500).map(({ id }) => id));
    }
    expect(ids).toEqual(all.map(({ id }) => id));
    expect(server.asked().filter((target) => target === SEARCHES)).toHaveLength(3);
  });

  test("a later page that fails is told as a call's failure is, without the server's copy of the key", async () => {
    const { execute, server } = await session(NEWEST, { [SEARCHES]: windowed });
    const { results: opened } = await execute(READ, { page: { unlimited: true } });
    const pull = () => opened[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(997);
    server.answers.set(SEARCHES, errorAnswer(400, `sent ${KEY}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBe("query");
    expect(refused.message).not.toContain(KEY);
    await opened[0]!.close();
  });
});

describe("what ends a run", () => {
  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, cancel } = await session(NEWEST, { [SEARCHES]: handler });
    const run = refusalOf(execute(READ, { runId: "run-1" }));
    await reached;
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(READ, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("the statement timeout, its call's deadline and its session", async () => {
    const { handler } = stalling();
    const late = await session(NEWEST, { [SEARCHES]: handler }, { statementTimeoutMs: 100 });
    expect(await refusalOf(late.execute(READ))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const { execute } = await session(NEWEST, { [SEARCHES]: handler });
    const started = performance.now();
    expect((await refusalOf(execute(READ, {}, { deadlineMs: 200 }))).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { [SEARCHES]: held.handler });
    const run = refusalOf(closed.execute(READ));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("connection");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving(NEWEST, { [SEARCHES]: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: READ, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own two requests, and the four that may be out at once.
    // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
    while (server.requests.length < 6) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("connection"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

describe("the key", () => {
  const forms = [KEY, JSON.stringify(KEY).slice(1, -1), encodeURIComponent(KEY)];

  /** Everything each call answers or throws, from a server that gives `answer` for every request after the open. */
  async function told(answer: Handler): Promise<string> {
    const targets = Object.keys(capturedAnswers(NEWEST));
    const opened = await session(NEWEST, Object.fromEntries(targets.map((target) => [target, answer])));
    const { record, handle, tree, source, panel, execute, server, close } = opened;
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "list", container: [], kind: "collection" }),
      () => tree({ action: "describe", path: ["orders"], kind: "collection" }),
      () => source(["orders"]),
      () => source(["orders"], "key"),
      () => execute(READ),
      () => execute(FEW),
      () => execute(FACETS),
      () => record.health(handle, callContext()),
      () => panel("overview"),
      () => panel("tables"),
      () => record.testConnection?.check?.(handle, callContext()),
    ];
    const seen: string[] = [];
    for (const call of calls) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time, as a user makes them.
      const said = await Promise.resolve(call()).catch((error: unknown) => {
        const { message, stack, cause } = error as Error;
        return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
      });
      // A result's rows are read, since they are no part of its JSON.
      const results = (said as { results?: unknown[] } | undefined)?.results;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      seen.push(JSON.stringify(results === undefined ? said : [said, await rowsOf(said as never)]));
    }
    expect(server.requests.length).toBeGreaterThanOrEqual(calls.length);
    await close();
    return seen.join("\n");
  }

  const holdsNone = (text: string) => {
    for (const form of forms) {
      expect(text).not.toContain(form);
      expect(text).not.toContain(JSON.stringify(form).slice(1, -1));
    }
  };

  test.each([400, 401, 403, 404, 408, 409, 422, 429, 500, 503])(
    "is in nothing told of a server that repeats it with %d",
    async (status) => {
      holdsNone(await told(errorAnswer(status, `sent ${forms.join(" and ")}`)));
    },
  );

  test("is in nothing told of a search that repeats it in its refusal", async () => {
    holdsNone(await told({ body: { results: [{ code: 400, error: `sent ${KEY}` }] } }));
  });

  test("is in no row, tree or source of a server that repeats it in every member", async () => {
    const said = `sent ${KEY}`;
    const hit = { document: { id: said, t: said }, highlight: { t: { snippet: said } } };
    const facet = { field_name: said, counts: [{ value: said, count: 1 }], stats: {} };
    const member = { name: said, id: said, description: said, fields: [{ name: said, type: said }] };
    const body = {
      ...member,
      ok: true,
      version: said,
      keys: [member],
      results: [{ found: 1, hits: [hit], facet_counts: [facet] }],
    };
    expect(await told({ body })).not.toContain("fixture-key");
  });
});

test("one search inside a session answers by its own collection", async () => {
  const { execute } = await session(NEWEST, {
    [SEARCHES]: searchesOf({ types: found([{ id: "mine" }]) }),
  });
  const text = (collection: string) => JSON.stringify({ search: { collection, q: "*", limit: 5 } });
  expect(await rowsOf(await execute(text("types")))).toEqual([{ id: "mine" }]);
  expect((await refusalOf(execute(text("other")))).message).toBe("no such search here.");
});
