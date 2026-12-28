/**
 * The served record against a server that answers what CouchDB 3.4.3 and 3.5.4 were captured to answer: each call Studio
 * makes, and what may never leave the package: a credential, a write on a read-only connection, and a word of a server
 * that repeats what it was sent.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { couchdbProviderImpl } from "../../src/provider";
import { capturedAnswers, capturedRefusal, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";
import { CHANGES, MAKES } from "../helpers/statements";

const NEWEST = VERSIONS.at(-1) ?? "";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(version: string, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(version), ...changed });
  cleanups.push(() => server.close());
  return server;
}

async function session(version: string, changed: Record<string, Handler> = {}, opening: Opening = {}) {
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
  const source = async (path: readonly string[], kind: string) =>
    record.objects?.source?.(handle, { path, kind }, callContext());
  const panel = async (name: string) =>
    record.monitoring?.panel?.(handle, { panel: name } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { limit: 500, offset: 0 }, ...rest }, callContext());
  return { server, record, handle, tree, source, panel, execute, close };
}

const TYPES = '{"find": {"db": "types", "selector": {}}}';
const FIND_TYPES = "POST /types/_find";
const OPENED = ["GET /_session", "GET /"];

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
  test("asks who is signed in and which server it is, and nothing else", async () => {
    const { server } = await session(NEWEST);
    expect(server.asked()).toEqual(OPENED);
    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([`Basic ${BASIC}`, `Basic ${BASIC}`]);
  });

  test.each(VERSIONS)("a wrong password for CouchDB %s is refused, and its sockets are closed", async (version) => {
    const { target, answer } = capturedRefusal(version, "a wrong password");
    const server = await serving(version, { [target]: answer });
    expect(await refusalOf(served().open(openContext(server.port)))).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("each request of it may take 30 seconds, whatever more the call allows", async () => {
    const server = await serving(NEWEST);
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const record = served();
      const { handle } = await record.open(openContext(server.port, { deadlineMs: 120_000 }));
      await record.close(handle, callContext());
      expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving(NEWEST);
    const openings: Opening[] = [
      { connection: { user: "" } },
      { connection: { host: "couchdb.example" } },
      { connection: { database: "_users" } },
      { egress: null },
    ];
    for (const opening of openings) {
      // oxlint-disable-next-line no-await-in-loop -- one connection at a time, so a failure names its own.
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.requests).toEqual([]);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const server = await serving(NEWEST);
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("an open that is stopped ends at once", async () => {
    const stop = new AbortController();
    const server = await serving(NEWEST, {
      "GET /_session": () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe.each(VERSIONS)("the tree and the source of CouchDB %s", (version) => {
  test("the databases, one's objects, their descriptions and sources", async () => {
    const { tree, source } = await session(version);
    const { containers } = (await tree({ action: "containers" })) as { containers: { name: string }[] };
    expect(containers.map(({ name }) => name)).toEqual([
      ...["a/b+c(d)$-_9", "empty", "events", "large", "many", "shop", "types", "writes"],
    ]);
    expect(await tree({ action: "count", container: ["shop"] })).toEqual({
      counts: { documents: { count: 1 }, view: { count: 2 }, design: { count: 2 } },
    });
    const { objects } = (await tree({ action: "list", container: ["shop"], kind: "view" })) as {
      objects: { path: string[] }[];
    };
    expect(objects.map(({ path }) => path)).toEqual([
      ["shop", "main/by_type"],
      ["shop", "main/count"],
    ]);
    const { detail } = (await tree({ action: "describe", path: ["shop", "_all_docs"], kind: "documents" })) as {
      detail: { columns: object[] };
    };
    expect(detail.columns).toHaveLength(9);
    for (const kind of ["documents", "view"]) {
      // oxlint-disable-next-line no-await-in-loop -- one kind at a time, so a failure names its own.
      const { details } = (await tree({ action: "describeMany", container: ["shop"], kind })) as { details: object[] };
      expect(details).toHaveLength(kind === "view" ? 2 : 1);
    }
    expect((await source(["shop", "_all_docs"], "documents"))?.parts).toHaveLength(4);
    expect((await source(["shop", "main/by_type"], "view"))?.parts).toHaveLength(1);
  });

  test("with a database in the connection the tree holds that one, and asks for no list", async () => {
    const { tree, server } = await session(version, {}, { connection: { database: "shop" } });
    expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "shop" }] });
    expect(server.asked()).toEqual(OPENED);
  });
});

describe("the console", () => {
  test.each(VERSIONS)("reads the documents of CouchDB %s, and says what was cut", async (version) => {
    const { execute } = await session(version);
    const answer = await execute(TYPES);
    expect(answer.executionTimeMs).toBeGreaterThanOrEqual(0);
    expect((await rowsOf(answer)).map(({ _id }) => _id)).toEqual([
      " sp ace?#&%+/",
      "att",
      "deep",
      "n",
      "n2",
      "p",
      "uni",
    ]);
  });

  test("a write is one request with what it answered", async () => {
    const { execute, server } = await session(NEWEST);
    const answer = await execute('{"put": {"db": "writes", "doc": {"_id":"made","n":1.10}}}');
    expect(await rowsOf(answer)).toEqual([
      { id: "made", rev: expect.stringMatching(/^1-/) as unknown as string, error: null, reason: null },
    ]);
    // The number is sent as it was typed.
    expect(server.requests.at(-1)?.text).toBe('{"docs":[{"_id":"made","n":1.10}]}');
    expect(server.asked()).toEqual([...OPENED, "POST /writes/_bulk_docs"]);
  });

  test("a write whose answer never came says that it may have been carried out, and is sent once", async () => {
    const { execute, server } = await session(NEWEST, {
      "POST /writes/_bulk_docs": (_, response) => void response.destroy(),
    });
    const refused = await refusalOf(execute('{"put": {"db": "writes", "doc": {}}}'));
    expect(refused.message).toContain("The write may have been carried out.");
    expect(server.asked()).toEqual([...OPENED, "POST /writes/_bulk_docs"]);
  });

  test("what the first part said is a warning of the answer, and is not said again at the close", async () => {
    const { execute } = await session(NEWEST);
    const { results, warnings } = await execute('{"find": {"db": "shop", "selector": {"total": 5}}}');
    expect(warnings).toEqual([{ message: "No matching index found, create an index to optimize query time." }]);
    expect((await results[0]!.close())?.warnings).toBeUndefined();
  });

  test("a later page that fails is told as a call's failure is, without the server's copy of a secret", async () => {
    const docs = Array.from({ length: 500 }, (_, at) => ({ _id: String(at) }));
    const { execute, server } = await session(NEWEST, { [FIND_TYPES]: { body: { docs, bookmark: "next" } } });
    const { results } = await execute(TYPES, { page: { unlimited: true } });
    const pull = () => results[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(500);
    server.answers.set(FIND_TYPES, errorAnswer(400, "bad_request", `sent ${PASSWORD}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBe("query");
    expect(refused.message).not.toContain(PASSWORD);
    await results[0]!.close();
  });

  const WRITES = [...MAKES, ...CHANGES.map(([, statement]) => statement)];

  test("no write is sent on a read-only connection, and a read is", async () => {
    const { execute, server } = await session(NEWEST, {}, { policy: { refuseWrites: true } });
    for (const statement of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    }
    expect(server.asked()).toEqual(OPENED);
    expect(await rowsOf(await execute(TYPES))).toHaveLength(7);
  });

  test("nor is one on a read-only open of Studio's, asked of the package itself", async () => {
    const server = await serving(NEWEST);
    const impl = couchdbProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    for (const statement of WRITES) {
      const run = impl.console!.execute!(handle, { statement, page: { unlimited: true } }, callContext());
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(run)).kind).toBe("refused-before-send");
    }
    await impl.close(handle, callContext());
    expect(server.asked()).toEqual(OPENED);
  });

  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle } = await session(NEWEST, { [FIND_TYPES]: handler });
    const run = refusalOf(execute(TYPES, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(TYPES, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("a read ends at the statement timeout, at its call's deadline and with its session", async () => {
    const { handler } = stalling();
    const late = await session(NEWEST, { [FIND_TYPES]: handler }, { statementTimeoutMs: 100 });
    const timedOut = await refusalOf(late.execute(TYPES));
    expect(timedOut).toMatchObject({ kind: "timeout", message: expect.stringContaining('write "update": false') });

    const { record, handle } = await session(NEWEST, { [FIND_TYPES]: handler });
    const started = performance.now();
    const request = { statement: TYPES, page: { unlimited: true } } as const;
    const read = record.console.execute(handle, request, callContext({ deadlineMs: 200 }));
    expect((await refusalOf(read)).message).toContain("did not answer within 1 second");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { [FIND_TYPES]: held.handler });
    const run = refusalOf(closed.execute(TYPES));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving(NEWEST, { [FIND_TYPES]: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: TYPES, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own two requests, and the four that may be out at once.
    // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
    while (server.requests.length < 6) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

describe("health, the panels and the check", () => {
  test.each(VERSIONS)("of CouchDB %s are served", async (version) => {
    const { record, handle, panel } = await session(version);
    expect((await record.health(handle, callContext())).description).toBe(`CouchDB ${version}`);
    expect(await panel("overview")).toMatchObject({ overview: { version, tableCount: 8 } });
    expect(((await panel("tables")) as { tables: object[] }).tables).toHaveLength(8);
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  });

  test("another panel is not served", async () => {
    const { panel } = await session(NEWEST);
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

test("a credential is in nothing that is answered or refused, when a server repeats it in every error", async () => {
  const forms = [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64"), BASIC];
  const targets = Object.keys(capturedAnswers(NEWEST));
  for (const status of [400, 401, 403, 404, 409, 500]) {
    const repeating = errorAnswer(status, `sent ${forms[0]}`, `sent ${forms.join(" and ")}`);
    const changed = Object.fromEntries(targets.map((target) => [target, repeating]));
    // oxlint-disable-next-line no-await-in-loop -- one status at a time, each with a server of its own.
    const { record, handle, tree, source, panel, execute, server, close } = await session(NEWEST, changed);
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "containers" }),
      () => tree({ action: "count", container: ["shop"] }),
      () => tree({ action: "list", container: ["shop"], kind: "view" }),
      () => tree({ action: "describe", path: ["shop", "_all_docs"], kind: "documents" }),
      () => source(["shop", "_all_docs"], "documents"),
      () => execute(TYPES),
      () => execute('{"put": {"db": "writes", "doc": {}}}'),
      () => execute('{"view": {"db": "shop", "design": "main", "view": "by_type"}}'),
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
      seen.push(JSON.stringify(said));
    }
    const text = seen.join("\n");
    expect(server.requests.length).toBeGreaterThan(calls.length);
    for (const form of forms) expect(text).not.toContain(form);
    // oxlint-disable-next-line no-await-in-loop -- closed before the next server is asked.
    await close();
  }
});

test("a row of a write that repeats a credential does not show it", async () => {
  const row = { id: "a", error: "forbidden", reason: `sent ${PASSWORD}` };
  const { execute } = await session(NEWEST, { "POST /writes/_bulk_docs": { status: 201, body: [row, row] } });
  const answer = await execute('{"bulk_docs": {"db": "writes", "docs": [{}, {}]}}');
  const text = JSON.stringify([await rowsOf(answer), answer.warnings]);
  expect(text).toContain("forbidden");
  expect(text).not.toContain(PASSWORD);
});
