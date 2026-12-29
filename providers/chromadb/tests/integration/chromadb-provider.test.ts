/**
 * The served record against a server that answers what Chroma 1.0.0 and 1.5.9 were captured to answer: each call Studio
 * makes, and what may never leave the package: a credential, a write on a read-only connection, and a word of a server
 * that repeats what it was sent.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { chromadbProviderImpl } from "../../src/provider";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD, USER } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import {
  COLLECTION,
  DATABASE,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  TENANT,
} from "../helpers/fake-server";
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

const READ = '{"get": {"collection": "docs"}}';
const ADD = '{"add": {"collection": "writes", "ids": ["made"], "embeddings": [[1,2]], "metadatas": [{"n":1.10}]}}';
const GET = `POST ${COLLECTION}/get`;
const LOCATED = `GET ${DATABASE}/collections/docs`;
const WRITES = `${DATABASE}/collections/00000000-0000-4000-8000-000000000002`;
const ADDED = [`GET ${DATABASE}/collections/writes`, `POST ${WRITES}/get`, `POST ${WRITES}/add`];
const OPENED = ["GET /api/v2/version", `GET ${TENANT}/databases?limit=1001`];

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
  test("asks which server it is and for the databases, and nothing else, each with the sign-in", async () => {
    const { server } = await session(NEWEST);
    expect(server.asked()).toEqual(OPENED);
    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([`Basic ${BASIC}`, `Basic ${BASIC}`]);
    const key = await session(NEWEST, {}, { connection: { user: "", database: "default_database" } });
    expect(key.server.asked()).toEqual(["GET /api/v2/version", `GET ${DATABASE}`]);
    expect(key.server.requests.map(({ headers }) => headers["x-chroma-token"])).toEqual([PASSWORD, PASSWORD]);
  });

  test("a sign-in a gateway refuses fails it, and its sockets are closed", async () => {
    const server = await serving(NEWEST, { [OPENED[1] as string]: { status: 401, body: `<html>${PASSWORD}</html>` } });
    expect(await refusalOf(served().open(openContext(server.port)))).toMatchObject({
      kind: "authentication",
      message: "The server refused the API key or the password.",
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
      { connection: { password: "" } },
      { connection: { host: "chroma.example" } },
      { connection: { host: "chroma.example", user: "" } },
      { connection: { tenant: ".." } },
      { connection: { database: ".." } },
      { egress: null },
    ];
    for (const opening of openings) {
      // oxlint-disable-next-line no-await-in-loop -- one connection at a time, so a failure names its own.
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.sockets.dialled).toBe(0);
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
      [OPENED[0] as string]: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe.each(VERSIONS)("Chroma %s", (version) => {
  test("the databases, one's collections, their descriptions and source", async () => {
    const { tree, source } = await session(version);
    expect(await tree({ action: "containers" })).toMatchObject({
      containers: [{ name: "default_database" }, { name: "team" }],
    });
    const container = ["default_database"];
    const kind = "collection";
    expect(await tree({ action: "count", container })).toEqual({ counts: { collection: { count: 5 } } });
    const { objects } = (await tree({ action: "list", container, kind })) as { objects: { name: string }[] };
    expect(objects.map(({ name }) => name)).toEqual(["docs", "empty", "large", "many", "writes"]);
    const path = ["default_database", "docs"];
    const { detail } = (await tree({ action: "describe", path, kind })) as { detail: { columns: { name: string }[] } };
    expect(detail.columns.map(({ name }) => name)).toEqual([
      ...["id", "document", "uri", "embedding", "big", "f", "lang"],
      ...(version === "1.0.0" ? [] : ["longs"]),
      ...["metadata.id", "n", "neg", "ok"],
      ...(version === "1.0.0" ? [] : ["tags"]),
    ]);
    const { details } = (await tree({ action: "describeMany", container, kind })) as { details: object[] };
    expect(details).toHaveLength(5);
    expect((await source(path, kind))?.parts).toHaveLength(version === "1.0.0" ? 3 : 4);
  });

  test("records with every digit, a search and a count", async () => {
    const { execute, server } = await session(version);
    const [a, b, c] = await rowsOf(await execute(READ));
    expect(a).toMatchObject({ id: "a", document: "red apple", big: "9007199254740993", "metadata.id": "mine", f: 1.1 });
    expect(b).toMatchObject({ id: "b/2", n: 2.5 });
    expect(c).toEqual({ id: "\u00fc \u202e", document: null });
    const query = '{"query": {"collection": "docs", "query_embeddings": [[1,0,0]]}}';
    expect((await rowsOf(await execute(query))).map(({ id, distance }) => [id, distance])[0]).toEqual(["a", 0]);
    expect(await rowsOf(await execute('{"count": {"collection": "docs"}}'))).toEqual([{ count: 3 }]);
    expect(server.asked().slice(2)).toEqual([
      ...[LOCATED, GET, LOCATED, `POST ${COLLECTION}/query`, LOCATED, `GET ${COLLECTION}/count`],
    ]);
  });

  test("a write is the look before it and one request, with what it answered", async () => {
    const { execute, server } = await session(version);
    expect(await rowsOf(await execute(ADD))).toEqual([{ ids: 1 }]);
    // The number is sent as it was typed.
    expect(server.requests.at(-1)?.text).toBe('{"ids":["made"],"embeddings":[[1,2]],"metadatas":[{"n":1.10}]}');
    expect(server.asked()).toEqual([...OPENED, ...ADDED]);
    const deleted = await execute('{"delete": {"collection": "writes", "where": {"none":1}}}');
    expect(await rowsOf(deleted)).toEqual([{ deleted: version === "1.0.0" ? null : 0 }]);
    expect(deleted.warnings).toHaveLength(version === "1.0.0" ? 1 : 0);
  });

  test("health, the panels and the check", async () => {
    const { record, handle, panel } = await session(version);
    expect((await record.health(handle, callContext())).description).toBe("Chroma 1.x");
    expect(await panel("overview")).toMatchObject({ overview: { version: "1.x", tableCount: 6 } });
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

describe("the tables panel", () => {
  test("of the connection's own database counts its collections", async () => {
    const { panel } = await session(NEWEST, {}, { connection: { database: "default_database" } });
    const { tables } = (await panel("tables")) as { tables: { tableName: string; rowCount: number }[] };
    expect(tables.map(({ tableName, rowCount }) => `${tableName} ${rowCount}`)).toEqual([
      ...["docs 3", "empty 0", "large 120", "many 5000", "writes 0"],
    ]);
  });
});

describe("the console", () => {
  test("a write whose answer never came says that it may have been carried out, and is sent once", async () => {
    const { execute, server } = await session(NEWEST, {
      [ADDED[2] as string]: (_, response) => void response.destroy(),
    });
    const refused = await refusalOf(execute(ADD));
    expect(refused.message).toContain("The write may have been carried out.");
    expect(server.asked()).toEqual([...OPENED, ...ADDED]);
  });

  test("a later page that fails is told as a call's failure is, without the server's copy of a secret", async () => {
    const ids = Array.from({ length: 250 }, (_, at) => `r${at}`);
    const none = ids.map(() => null);
    const { execute, server } = await session(NEWEST, { [GET]: { body: { ids, documents: none, metadatas: none } } });
    const { results } = await execute(READ, { page: { unlimited: true } });
    const pull = () => results[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(250);
    server.answers.set(GET, errorAnswer(400, "InvalidArgumentError", `sent ${PASSWORD}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBe("query");
    expect(refused.message).not.toContain(PASSWORD);
    await results[0]!.close();
  });

  const EVERY_WRITE = [...MAKES, ...CHANGES.map(([, statement]) => statement)];

  test("no write is sent on a read-only connection, also from a held page, and a read is", async () => {
    const { execute, server } = await session(NEWEST, {}, { policy: { refuseWrites: true } });
    for (const statement of EVERY_WRITE) {
      for (const offset of [0, 500]) {
        // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
        expect(await refusalOf(execute(statement, { page: { limit: 500, offset } }))).toMatchObject({
          kind: "refused-before-send",
          outcome: "not-sent",
        });
      }
    }
    expect(server.asked()).toEqual(OPENED);
    expect(await rowsOf(await execute(READ))).toHaveLength(3);
  });

  test("nor is one on a read-only open of Studio's, asked of the package itself", async () => {
    const server = await serving(NEWEST);
    const impl = chromadbProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    for (const statement of EVERY_WRITE) {
      const run = impl.console!.execute!(handle, { statement, page: { unlimited: true } }, callContext());
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(run)).kind).toBe("refused-before-send");
    }
    await impl.close(handle, callContext());
    expect(server.asked()).toEqual(OPENED);
  });

  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle } = await session(NEWEST, { [GET]: handler });
    const run = refusalOf(execute(READ, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(READ, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("a write that waits behind other requests is not sent once it is cancelled, and they go on", async () => {
    const held: (() => void)[] = [];
    const holding =
      (body: string): Handler =>
      (_, response) => {
        held.push(() => response.end(body));
        return undefined;
      };
    const heldOf = async (count: number) => {
      // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
      while (held.length < count) await Bun.sleep(1);
    };
    const { execute, record, handle, server } = await session(NEWEST, {
      [GET]: holding('{"ids":["a"],"documents":[null],"metadatas":[null]}'),
      [ADDED[0] as string]: holding(JSON.stringify({ id: WRITES.split("/").at(-1), name: "writes" })),
      [`GET ${DATABASE}/collections/last`]: holding(JSON.stringify({ id: COLLECTION.split("/").at(-1), name: "last" })),
    });
    // Three reads and the write's own question for its collection are out, and a fourth read waits for the next turn.
    const reads = Array.from({ length: 3 }, () => execute(READ));
    await heldOf(3);
    const statement = '{"delete": {"collection": "writes", "where": {"none":1}}}';
    const write = refusalOf(execute(statement, { runId: "write" }));
    await heldOf(4);
    reads.push(execute(READ.replace("docs", "last")));
    held.pop()?.();
    await heldOf(4);
    // The turn is the fourth read's, so the delete itself waits.
    await record.console.cancel?.(handle, { runId: "write" }, callContext());
    expect((await write).message).toBe("The request was cancelled. Nothing was written.");
    held.splice(0).forEach((end) => end());
    const last = heldOf(1).then(() => held.pop()?.());
    for (const read of reads) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its own.
      expect(await rowsOf(await read)).toHaveLength(1);
    }
    await last;
    expect(server.asked().filter((target) => target.endsWith("/delete"))).toEqual([]);
  });

  test("a read ends at the statement timeout, at its call's deadline and with its session", async () => {
    const { handler } = stalling();
    const late = await session(NEWEST, { [GET]: handler }, { statementTimeoutMs: 100 });
    expect(await refusalOf(late.execute(READ))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });

    const { record, handle } = await session(NEWEST, { [GET]: handler });
    const started = performance.now();
    const request = { statement: READ, page: { unlimited: true } } as const;
    const read = record.console.execute(handle, request, callContext({ deadlineMs: 200 }));
    expect((await refusalOf(read)).message).toContain("did not answer within 1 second");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { [GET]: held.handler });
    const run = refusalOf(closed.execute(READ));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving(NEWEST, { [LOCATED]: () => undefined });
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
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

describe("a credential", () => {
  const forms = [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64"), BASIC];

  /** Everything each call answers or throws, from a server that gives `answer` for every request after the open. */
  async function told(answer: Handler, connection: Opening["connection"] = {}): Promise<string> {
    const changed = Object.fromEntries(Object.keys(capturedAnswers(NEWEST)).map((target) => [target, answer]));
    const opened = await session(NEWEST, changed, { connection });
    const { record, handle, tree, source, panel, execute, server, close } = opened;
    const path = ["default_database", "docs"];
    const kind = "collection";
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "containers" }),
      () => tree({ action: "count", container: ["default_database"] }),
      () => tree({ action: "list", container: ["default_database"], kind }),
      () => tree({ action: "describe", path, kind }),
      () => source(path, kind),
      () => execute(READ),
      () => execute(ADD),
      () => execute('{"query": {"collection": "docs", "query_embeddings": [[1]]}}'),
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
    expect(server.requests.length).toBeGreaterThanOrEqual(calls.length);
    await close();
    return seen.join("\n");
  }

  test.each([400, 401, 403, 404, 409, 429, 500])(
    "is in nothing told of a server that repeats it with %d",
    async (status) => {
      for (const connection of [{ user: "" }, { user: USER }]) {
        // oxlint-disable-next-line no-await-in-loop -- one sign-in at a time, each with a server of its own.
        const text = await told(errorAnswer(status, `sent ${PASSWORD}`, `sent ${forms.join(" and ")}`), connection);
        for (const form of forms) expect(text).not.toContain(form);
      }
    },
  );

  test("is in no row, tree or source of a server that repeats it in every member", async () => {
    const text = `sent ${PASSWORD}`;
    const record = { ids: [text], documents: [text], metadatas: [{ [text]: text }], uris: [text] };
    const body = { id: COLLECTION.split("/").at(-1), name: "docs", metadata: { text }, is_executor_ready: true };
    expect(await told({ body: { ...body, ...record } })).not.toContain(PASSWORD);
    expect(await told({ body: [{ ...body, name: text }] })).not.toContain(PASSWORD);
  });
});
