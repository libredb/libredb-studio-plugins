/**
 * The served record against a server that answers what Meilisearch 1.35.1 and 1.60.2 were captured to answer: each call
 * Studio makes, and what may never happen: a write or a cancel on a read-only connection, a cancel behind a failure, and
 * the key in anything that is told.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { meilisearchProviderImpl } from "../../src/provider";
import { capturedAnswers, capturedRefusal, VERSIONS } from "../helpers/captures";
import { KEY } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";
import { callContext, type CallOptions, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const NEWEST = VERSIONS.at(-1) ?? "1.60.2";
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
  const source = async (path: readonly string[]) =>
    record.objects?.source?.(handle, { path, kind: "index" }, callContext());
  const panel = async (name: string) =>
    record.monitoring?.panel?.(handle, { panel: name } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}, options: CallOptions = {}) =>
    record.console.execute(handle, { statement, page: { limit: 500, offset: 0 }, ...rest }, callContext(options));
  const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
  return { server, record, handle, tree, source, panel, execute, cancel, close };
}

const READ = '{"documents": {"index": "types"}}';
const SEARCH = '{"search": {"index": "movies", "q": "river", "limit": 3}}';
const ADD = '{"add": {"index": "types", "documents": [{"key": 7, "price": 1.10}]}}';
const UPDATE = '{"update": {"index": "types", "documents": [{"key": 7}]}}';
const DELETE = '{"delete": {"index": "types", "ids": [404]}}';
const EVERY_WRITE = [ADD, UPDATE, DELETE, '{"delete": {"index": "types", "filter": "big = 1"}}'];

const FETCH = "POST /indexes/types/documents/fetch";
const LOOK = "GET /indexes/types";
const ADDED = "POST /indexes/types/documents";
const TASK = "GET /tasks/7";
const CANCEL = "POST /tasks/cancel?uids=7";
const OPENED = ["GET /version"];
const ACCEPTED: Handler = { status: 202, body: { taskUid: 7, status: "enqueued" } };
const task = (status: string, details: object = {}): Handler => ({
  body: { uid: 7, status, details, duration: null, error: null },
});
const DONE = task("succeeded", { receivedDocuments: 1, indexedDocuments: 1 });
const canceling = { status: 200, body: { taskUid: 8, status: "enqueued" } };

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
  test("asks for the version and nothing else, with the key", async () => {
    const { server } = await session();
    expect(server.asked()).toEqual(OPENED);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  test("a server without a key is asked with none", async () => {
    const server = await serving();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { password: "" } }));
    expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
    const check = await record.testConnection?.check?.(handle, callContext());
    expect(check?.cautions.map(({ id }) => id)).toEqual(["no-key-asked"]);
    await record.close(handle, callContext());
  });

  test.each(VERSIONS)("a wrong key fails it, and its sockets are closed: %s", async (version) => {
    const { status, body } = capturedRefusal(version, "a wrong key");
    const every = Object.fromEntries(Object.keys(capturedAnswers(version)).map((target) => [target, { status, body }]));
    const server = await serving(version, {
      ...every,
      "POST /indexes/studio-sign-in-check/search": { status, body },
    });
    const refused = await refusalOf(served().open(openContext(server.port)));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).toContain("The server refused the API key");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("each request of it may take 30 seconds, whatever more the call allows", async () => {
    const server = await serving();
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const record = served();
      const { handle } = await record.open(openContext(server.port, { deadlineMs: 120_000 }));
      await record.close(handle, callContext());
      expect(timeout.mock.calls).toEqual([[30_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving();
    const openings: readonly Opening[] = [
      { connection: { host: "meilisearch.example" } },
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

describe.each(VERSIONS)("Meilisearch %s", (version) => {
  test("the indexes, their descriptions and a source", async () => {
    const { tree, source } = await session(version);
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toEqual({ counts: { index: { count: 6 } } });
    const { objects } = (await tree({ action: "list", container: [], kind: "index" })) as {
      objects: { name: string }[];
    };
    expect(objects.map(({ name }) => name)).toEqual(["empty", "movies", "nested", "remote", "types", "vectors"]);
    const { detail } = (await tree({ action: "describe", path: ["movies"], kind: "index" })) as {
      detail: { columns: { name: string }[] };
    };
    expect(detail.columns.map(({ name }) => name)).toEqual(["id", "title", "genre", "year", "n"]);
    const { details } = (await tree({ action: "describeMany", container: [], kind: "index" })) as { details: object[] };
    expect(details).toHaveLength(6);
    expect((await source(["movies"]))?.parts).toHaveLength(3);
  });

  test("documents with every digit, a search and the tasks", async () => {
    const { execute, server } = await session(version);
    const [first] = await rowsOf(await execute(READ));
    expect(first).toMatchObject({ key: 1, big: "9007199254740993", most: "18446744073709551615", half: 0.1 });
    expect(await rowsOf(await execute(SEARCH))).toHaveLength(3);
    expect(await rowsOf(await execute('{"tasks": {"limit": 2}}'))).toHaveLength(2);
    expect(server.asked().slice(1, 3)).toEqual([LOOK, FETCH]);
  });

  test("health, the panels and the check", async () => {
    const { record, handle, panel } = await session(version);
    expect((await record.health(handle, callContext())).description).toBe(`Meilisearch ${version}`);
    expect(await panel("overview")).toMatchObject({ overview: { version, tableCount: 6 } });
    expect(await panel("tables")).toMatchObject({ tables: { length: 6 } });
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });

  test("a key without the right is told of what it lacks, whatever is asked", async () => {
    const { status, body } = capturedRefusal(version, "a key without the right");
    const targets = Object.keys(capturedAnswers(version));
    const calls = ({ tree, source, panel, execute, record, handle }: Awaited<ReturnType<typeof session>>) => [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "describe", path: ["types"], kind: "index" }),
      () => source(["types"]),
      () => execute(READ),
      () => execute(SEARCH),
      () => execute('{"tasks": {"limit": 2}}'),
      () => record.health(handle, callContext()),
      () => panel("overview"),
      () => panel("tables"),
      () => record.testConnection?.check?.(handle, callContext()),
    ];
    const kinds = new Set<unknown>();
    const opened = await session(version);
    for (const target of targets) {
      const before = opened.server.answers.get(target) as Handler;
      opened.server.answers.set(target, { status, body });
      for (const call of calls(opened)) {
        // oxlint-disable-next-line no-await-in-loop -- one call at a time, with one target refused.
        const said = await Promise.resolve(call()).then(
          () => "answered",
          (error: Error) => refusalOf(Promise.reject(error)),
        );
        kinds.add(typeof said === "string" ? said : said.kind);
        if (typeof said !== "string") expect(said.message).toMatch(/key/);
      }
      opened.server.answers.set(target, before);
    }
    expect(kinds).toEqual(new Set(["answered", "permission"]));
  });
});

describe("a write", () => {
  const written = { [ADDED]: ACCEPTED, [TASK]: DONE };

  test("is a look, one request with the digits typed, and its task", async () => {
    const { execute, server } = await session(NEWEST, written);
    expect(await rowsOf(await execute(ADD))).toEqual([
      { task: 7, status: "succeeded", received: 1, indexed: 1, duration: null },
    ]);
    expect(server.asked()).toEqual([...OPENED, LOOK, ADDED, TASK]);
    expect(server.requests[2]?.text).toBe('[{"key":7,"price":1.10}]');
  });

  test("an update is a PUT with the key and the same digits", async () => {
    const { execute, server } = await session(NEWEST, { "PUT /indexes/types/documents": ACCEPTED, [TASK]: DONE });
    expect(await rowsOf(await execute(UPDATE.replace("7", '7, "n": 1.0')))).toHaveLength(1);
    const put = server.requests[2];
    expect([put?.target, put?.text, put?.headers.authorization]).toEqual([
      "PUT /indexes/types/documents",
      '[{"key":7,"n":1.0}]',
      `Bearer ${KEY}`,
    ]);
  });

  test("whose answer never came says that it may have been carried out, and is sent once", async () => {
    const { execute, server } = await session(NEWEST, {
      [ADDED]: (_, response) => void response.destroy() as undefined,
    });
    expect((await refusalOf(execute(ADD))).message).toContain("The write may have been carried out.");
    expect(server.asked()).toEqual([...OPENED, LOOK, ADDED]);
  });

  test("no write and no cancel is sent on a read-only connection, also from a held page, and a read is", async () => {
    const { execute, server, cancel } = await session(NEWEST, {}, { policy: { refuseWrites: true } });
    for (const statement of EVERY_WRITE) {
      for (const offset of [0, 500]) {
        const run = execute(statement, { page: { limit: 500, offset }, runId: "w" });
        // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
        await cancel("w");
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect(await refusalOf(run)).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      }
    }
    expect(server.asked()).toEqual(OPENED);
    expect(await rowsOf(await execute(READ))).toHaveLength(2);
  });

  test("nor is one on a read-only open of Studio's, asked of the package itself", async () => {
    const server = await serving();
    const impl = meilisearchProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    for (const statement of EVERY_WRITE) {
      const run = impl.console!.execute!(handle, { statement, page: { unlimited: true } }, callContext());
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      expect((await refusalOf(run)).kind).toBe("refused-before-send");
    }
    await impl.close(handle, callContext());
    expect(server.asked()).toEqual(OPENED);
  });
});

describe("a stop of a write", () => {
  /** A task that runs until it is asked to be cancelled. */
  const running = () => {
    let status = "processing";
    const { promise, resolve } = Promise.withResolvers<void>();
    return {
      looked: promise,
      answers: {
        [ADDED]: ACCEPTED,
        [TASK]: () => (resolve(), task(status) as object),
        [CANCEL]: () => ((status = "canceled"), canceling),
      } satisfies Record<string, Handler>,
    };
  };
  const cancels = ({ server }: { server: FakeServer }) => server.asked().filter((target) => target === CANCEL).length;

  test("by a cancel cancels its task once, and says so", async () => {
    const { looked, answers } = running();
    const opened = await session(NEWEST, answers);
    const run = refusalOf(opened.execute(ADD, { runId: "w" }));
    await looked;
    expect(await opened.cancel("w")).toEqual({ cancelled: true });
    expect(await run).toMatchObject({
      kind: "cancelled",
      message: "Task 7 was cancelled. Nothing of it was stored.",
    });
    expect(cancels(opened)).toBe(1);
  });

  test("by its caller, which is gone, does the same", async () => {
    const { looked, answers } = running();
    const opened = await session(NEWEST, answers);
    const caller = new AbortController();
    const run = refusalOf(opened.execute(ADD, {}, { signal: caller.signal }));
    await looked;
    caller.abort();
    expect((await run).kind).toBe("cancelled");
    expect(cancels(opened)).toBe(1);
  });

  test("before the write sends none, and says that nothing was written", async () => {
    const { handler, reached } = stalling();
    const opened = await session(NEWEST, { [LOOK]: handler });
    const run = refusalOf(opened.execute(ADD, { runId: "w" }));
    await reached;
    await opened.cancel("w");
    expect((await run).message).toBe("The request was cancelled. Nothing was written.");
    expect(opened.server.asked()).toEqual([...OPENED, LOOK]);
  });

  test("while the write is out waits for the task's number, and cancels that", async () => {
    const { answers } = running();
    let answer: (() => void) | undefined;
    const { promise: reached, resolve } = Promise.withResolvers<void>();
    const opened = await session(NEWEST, {
      ...answers,
      [ADDED]: (_, response) => {
        answer = () => response.writeHead(202).end(JSON.stringify({ taskUid: 7 }));
        resolve();
        return undefined;
      },
    });
    const run = refusalOf(opened.execute(ADD, { runId: "w" }));
    await reached;
    await opened.cancel("w");
    await Bun.sleep(30);
    answer?.();
    expect((await run).message).toBe("Task 7 was cancelled. Nothing of it was stored.");
    expect(cancels(opened)).toBe(1);
  });

  test("waits for no read, however many of them hang", async () => {
    const { looked, answers } = running();
    const opened = await session(NEWEST, { ...answers, [FETCH]: () => undefined });
    const run = refusalOf(opened.execute(ADD, { runId: "w" }));
    await looked;
    const caller = new AbortController();
    const reads = Array.from({ length: 6 }, () => refusalOf(opened.execute(READ, {}, { signal: caller.signal })));
    const out = () => opened.server.asked().filter((target) => target === FETCH).length;
    // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
    while (out() < 4) await Bun.sleep(5);
    const started = performance.now();
    await opened.cancel("w");
    expect((await run).message).toBe("Task 7 was cancelled. Nothing of it was stored.");
    expect(performance.now() - started).toBeLessThan(2_000);
    caller.abort();
    await Promise.all(reads);
  });

  test("is not what the end of its time is, nor a failure: nothing is cancelled then", async () => {
    const { answers } = running();
    const late = await session(NEWEST, answers, { statementTimeoutMs: 1_200 });
    const { warnings } = await late.execute(ADD);
    expect(warnings?.map(({ message }) => message)).toEqual([
      'Task 7 is not over yet. Ask for it with {"tasks": {"uids": [7]}}.',
    ]);
    expect(cancels(late)).toBe(0);

    const deadline = await session(NEWEST, running().answers);
    // The host's signal fires with the deadline.
    const signal = AbortSignal.timeout(2_300);
    expect(await rowsOf(await deadline.execute(ADD, {}, { deadlineMs: 2_300, signal }))).toMatchObject([
      { task: 7, status: "processing" },
    ]);
    await Bun.sleep(500);
    expect(cancels(deadline)).toBe(0);

    const stalled = stalling();
    const cut = await session(NEWEST, { ...running().answers, [TASK]: stalled.handler });
    await cut.execute(ADD, {}, { deadlineMs: 2_300, signal: AbortSignal.timeout(2_300) }).catch(() => undefined);
    await Bun.sleep(300);
    expect(cancels(cut)).toBe(0);
  });
});

describe("the console", () => {
  test("a later page that fails is told as a call's failure is, without the server's copy of the key", async () => {
    const results = Array.from({ length: 500 }, (_, key) => ({ key }));
    const { execute, server } = await session(NEWEST, { [FETCH]: { body: { results } } });
    const { results: opened } = await execute(READ, { page: { unlimited: true } });
    const pull = () => opened[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(500);
    server.answers.set(FETCH, errorAnswer(400, "invalid_document_filter", `sent ${KEY}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBe("query");
    expect(refused.message).not.toContain(KEY);
    await opened[0]!.close();
  });

  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, cancel } = await session(NEWEST, { [FETCH]: handler });
    const run = refusalOf(execute(READ, { runId: "run-1" }));
    await reached;
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(READ, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("a read ends at the statement timeout, at its call's deadline and with its session", async () => {
    const { handler } = stalling();
    const late = await session(NEWEST, { [FETCH]: handler }, { statementTimeoutMs: 100 });
    expect(await refusalOf(late.execute(READ))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const { execute } = await session(NEWEST, { [FETCH]: handler });
    const started = performance.now();
    expect((await refusalOf(execute(READ, {}, { deadlineMs: 200 }))).message).toContain(
      "did not answer within 1 second",
    );
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { [FETCH]: held.handler });
    const run = refusalOf(closed.execute(READ));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("connection");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving(NEWEST, { [LOOK]: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: READ, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own request, and the four that may be out at once.
    // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
    while (server.requests.length < 5) await Bun.sleep(5);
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
    const targets = [...Object.keys(capturedAnswers(NEWEST)), ADDED, TASK, "GET /tasks?limit=20", LOOK];
    const opened = await session(NEWEST, Object.fromEntries(targets.map((target) => [target, answer])));
    const { record, handle, tree, source, panel, execute, server, close } = opened;
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "list", container: [], kind: "index" }),
      () => tree({ action: "describe", path: ["types"], kind: "index" }),
      () => source(["types"]),
      () => execute(READ),
      () => execute(ADD),
      () => execute(SEARCH),
      () => execute('{"tasks": {}}'),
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
      seen.push(JSON.stringify(results === undefined ? said : await rowsOf(said as never)));
    }
    expect(server.requests.length).toBeGreaterThanOrEqual(calls.length);
    await close();
    return seen.join("\n");
  }

  test.each([400, 401, 403, 404, 409, 429, 500])(
    "is in nothing told of a server that repeats it with %d",
    async (status) => {
      const text = await told(errorAnswer(status, `sent ${KEY}`, `sent ${forms.join(" and ")}`));
      for (const form of forms) {
        expect(text).not.toContain(form);
        expect(text).not.toContain(JSON.stringify(form).slice(1, -1));
      }
    },
  );

  test("is in no row, tree or source of a server that repeats it in every member", async () => {
    const said = `sent ${KEY}`;
    const member = { uid: "types", primaryKey: "key", updatedAt: said, key: 1, text: said, status: "available" };
    const body = { ...member, results: [member], hits: [member], indexes: { types: member }, pkgVersion: said };
    const text = await told({ body });
    expect(text).not.toContain("fixture-key");
  });
});
