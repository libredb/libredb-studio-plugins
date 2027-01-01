/**
 * The served record against a server that answers what Azurite 3.38.0 was captured to answer: each call Studio makes,
 * and what may never leave the package: a key, a SAS, and a word of a server that repeats what it was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { RowName } from "../../src/requests";
import { listOf } from "../helpers/answers";
import { bodyOf, CAPTURES } from "../helpers/captures";
import { KEY, SAS, SIGNATURE } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import { type FakeAzure, fakeAzure, type Handler, refusalXml } from "../helpers/fake-azure";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Answers = Readonly<Partial<Record<RowName, Handler>>>;

/** The smallest lists an open asks for, which no capture has. */
const OPENING: Answers = {
  containers: { headers: { server: "Azurite-Blob/3.38.0" }, body: listOf("Containers", ["trial"], "trial") },
  tables: { body: { value: [{ TableName: "orders" }] } },
  queues: { body: listOf("Queues", ["jobs"], "jobs") },
};

/** What was captured under `name`, for a request of another form. */
function replyOf(name: "entities" | "blobs"): Handler {
  const { status, headers } = CAPTURES[name];
  return { status, headers, body: bodyOf(CAPTURES[name]) };
}

async function serving(answers: Answers = {}): Promise<FakeAzure> {
  const server = await fakeAzure({ ...OPENING, ...answers });
  cleanups.push(() => server.close());
  return server;
}

async function session(changed: Answers = {}, opening: Opening = {}) {
  const server = await serving();
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  // From here on the captured answers, but for those a test changes.
  for (const row of Object.keys(OPENING) as RowName[]) server.answers.delete(row);
  for (const [row, handler] of Object.entries(changed)) server.answers.set(row as RowName, handler);
  server.requests.length = 0;
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const objects = record.objects!;
  const tree = async (request: object): Promise<unknown> => objects.tree?.(handle, request as never, callContext());
  const keys = async (request: object): Promise<unknown> => objects.keyScan?.(handle, request as never, callContext());
  const source = async (kind: string, path: string[]): Promise<unknown> =>
    objects.source?.(handle, { kind, path } as never, callContext());
  const content = async (request: object): Promise<unknown> =>
    objects.content?.(handle, request as never, callContext());
  const panel = async (each: string): Promise<unknown> =>
    record.monitoring?.panel?.(handle, { panel: each } as never, callContext());
  const execute = (request: object, rest: Partial<ExecuteRequest> = {}) => {
    const statement = JSON.stringify(request);
    return record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext());
  };
  const check = async () => record.testConnection?.check?.(handle, callContext());
  return { server, record, handle, tree, keys, source, content, panel, execute, check, close };
}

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

const ENTITIES = { entities: { table: "orders" } };

describe("open", () => {
  test("asks each service for its smallest list, and knows the server by its own name", async () => {
    const server = await serving();
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    cleanups.push(() => record.close(handle, callContext()));
    expect(server.asked().toSorted()).toEqual(["containers", "queues", "tables"]);
    expect(serverVersion).toBe("Azurite 3.38.0");
    const { description, roundTripMs } = await record.health(handle, callContext());
    expect(description).toBe("Azurite 3.38.0");
    expect(roundTripMs).toBeGreaterThanOrEqual(0);
  });

  test("with a SAS that one service refuses works, and the check says so", async () => {
    const no = refusalXml(403, "AuthorizationServiceMismatch");
    const server = await serving({ queues: no });
    const record = served();
    const connection = { authMethod: "sas", password: SAS };
    const { handle } = await record.open(openContext(server.port, { connection }));
    cleanups.push(() => record.close(handle, callContext()));
    const { cautions = [] } = (await record.testConnection?.check?.(handle, callContext())) ?? {};
    expect(cautions.map(({ id }) => id)).toEqual(["service-refused"]);
  });

  test("with a wrong key does not, says what to change, and lets go of its sockets", async () => {
    const no = refusalXml(403, "AuthenticationFailed", `Signature did not match: ${KEY}`);
    const server = await serving({ containers: no, queues: no, tables: no });
    const refusal = await refusalOf(served().open(openContext(server.port)));
    expect(refusal.kind).toBe("authentication");
    expect(refusal.message).not.toContain(KEY.slice(0, 16));
    expect(server.requests).toHaveLength(3);
    // An idle socket is kept for seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets.open).toBe(0);
  });

  test("of a refused connection sends nothing", async () => {
    const server = await serving();
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { authMethod: "sas" } },
      { connection: { authMethod: "application", password: "secret" } },
      { connection: { host: "logs.example" } },
      { connection: { database: "blobs/a" } },
      { egress: null },
    ];
    for (const opening of openings) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its own.
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.sockets.dialled).toBe(0);
  });

  test("hands on a refusal of Studio's egress service as it is", async () => {
    const server = await serving();
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("that is stopped ends at once", async () => {
    const stop = new AbortController();
    const server = await serving({
      containers: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("the tree", () => {
  test("holds containers, tables and queues, and counts them", async () => {
    const { tree } = await session();
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    const { counts } = (await tree({ action: "count", container: [] })) as { counts: Record<string, unknown> };
    expect(Object.keys(counts).toSorted()).toEqual(["container", "queue", "table"]);
    const named = async (kind: string) =>
      ((await tree({ action: "list", container: [], kind })) as { objects: { name: string }[] }).objects.map(
        ({ name }) => name,
      );
    expect(await named("container")).toContain("trial");
    expect(await named("table")).toContain("orders");
    expect(await named("queue")).toContain("jobs");
  });

  test("shows what a container, a queue and a blob state of themselves", async () => {
    const { source, server } = await session();
    for (const [kind, name] of [
      ["container", "trial"],
      ["queue", "jobs"],
      ["blob", "trial/a/1.csv"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its own.
      expect(JSON.stringify(await source(kind, [name]))).toContain('"label":"Properties"');
    }
    expect(server.asked()).toEqual(["container", "queue", "blob", "bytes"]);
  });

  test("another panel than the overview is not served", async () => {
    const { panel } = await session();
    expect(await panel("overview")).toMatchObject({ overview: { version: "Azurite 3.38.0" } });
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

describe("the console", () => {
  test("reads entities, blobs and messages of the captured server", async () => {
    // The page Studio asks for has another size than the one that was captured.
    const { execute } = await session({ entities: replyOf("entities"), blobs: replyOf("blobs") });
    const rows = await rowsOf(await execute({ entities: { table: "types" } }));
    const texts = JSON.stringify(rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.every(({ PartitionKey, Timestamp }) => PartitionKey !== undefined && Timestamp !== undefined),
    ).toBeTrue();
    expect(texts).not.toContain("odata");
    const blobs = await rowsOf(await execute({ blobs: { container: "trial" } }));
    expect(blobs.map(({ name }) => name)).toContain("a/1.csv");
    const messages = await rowsOf(await execute({ messages: { queue: "jobs" } }));
    expect(messages.length).toBeGreaterThan(0);
    const none = await execute({ messages: { queue: "empty-queue" } });
    expect(await rowsOf(none)).toEqual([]);
  });

  test("pages entities, and a page nobody read up to is not offered", async () => {
    const all = Array.from({ length: 1_200 }, (_, at) => ({ PartitionKey: "p", RowKey: String(at).padStart(5, "0") }));
    const paging: Handler = ({ query }) => {
      const asked = new URLSearchParams(query);
      const from = Number(asked.get("NextRowKey") ?? 0);
      const upTo = from + Math.min(Number(asked.get("$top")), 1_000);
      const headers: Record<string, string> = {};
      if (upTo < all.length) {
        headers["x-ms-continuation-NextPartitionKey"] = "p";
        headers["x-ms-continuation-NextRowKey"] = String(upTo);
      }
      return { headers, body: { value: all.slice(from, upTo) } };
    };
    const { execute } = await session({ entities: paging });
    const keys: unknown[] = [];
    for (const offset of [0, 500, 1_000]) {
      // oxlint-disable-next-line no-await-in-loop -- a page goes on from the one before it.
      const rows = await rowsOf(await execute(ENTITIES, { page: { limit: 501, offset } }));
      keys.push(...rows.slice(0, 500).map(({ RowKey }) => RowKey));
    }
    expect(keys).toEqual(all.map(({ RowKey }) => RowKey));
    const gone = execute({ entities: { table: "types" } }, { page: { limit: 501, offset: 500 } });
    expect((await refusalOf(gone)).kind).toBe("offset-unsupported");
  });

  test("sends nothing for a text that is no read, and a queue's second page", async () => {
    const { execute, server } = await session();
    for (const request of [{}, [], { entities: {} }, { delete: {} }, { messages: { queue: "a", peekonly: false } }]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its own.
      expect(await refusalOf(execute(request))).toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("Nothing was sent."),
      });
    }
    const second = execute({ messages: { queue: "jobs" } }, { page: { limit: 501, offset: 500 } });
    expect((await refusalOf(second)).kind).toBe("offset-unsupported");
    expect(server.requests).toEqual([]);
  });

  test("a later page that fails is told as a call's failure is", async () => {
    let asked = 0;
    const { execute } = await session({
      entities: () => {
        asked += 1;
        if (asked > 1) return refusalXml(403, "AuthorizationPermissionMismatch");
        return {
          headers: { "x-ms-continuation-NextPartitionKey": "q" },
          body: { value: [{ PartitionKey: "p", RowKey: "1" }] },
        };
      },
    });
    const { results } = await execute(ENTITIES);
    const pull = () => results[0]!.next({ maxRows: 1, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(1);
    expect((await refusalOf(pull())).kind).toBe("permission");
    await results[0]!.close();
  });
});

describe("a cancel", () => {
  test("ends its own run and no other, and sends nothing", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle, server } = await session({ entities: handler });
    const run = refusalOf(execute(ENTITIES, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(ENTITIES, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(server.asked()).toEqual(["entities"]);
  });

  test.each([
    ["the call's end alone", ["abort"]],
    ["the call's end, then a cancel", ["abort", "cancel"]],
    ["a cancel, then the call's end", ["cancel", "abort"]],
  ])("%s ends a whole read once", async (_what, steps) => {
    const { handler, reached } = stalling();
    const { record, handle } = await session({ entities: handler });
    const stop = new AbortController();
    const request = { statement: JSON.stringify(ENTITIES), page: { unlimited: true }, runId: "run-1" } as const;
    const run = refusalOf(record.console.execute(handle, request, callContext({ signal: stop.signal })));
    await reached;
    for (const step of steps) {
      if (step === "abort") stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- the order of the steps is what is tried.
      else await record.console.cancel?.(handle, { runId: "run-1" }, callContext());
    }
    expect((await run).kind).toBe("cancelled");
    expect(await record.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });
  });
});

describe("a call's end", () => {
  test("is the statement timeout, its deadline or its session", async () => {
    const { handler } = stalling();
    const late = await session({ entities: handler }, { statementTimeoutMs: 1_000 });
    expect((await refusalOf(late.execute(ENTITIES))).kind).toBe("timeout");

    const { record, handle } = await session({ entities: handler });
    const request = { statement: JSON.stringify(ENTITIES), page: { unlimited: true } } as const;
    const ended = refusalOf(record.console.execute(handle, request, callContext({ deadlineMs: 200 })));
    expect((await ended).kind).toBe("timeout");

    const waiting = stalling();
    const closing = await session({ entities: waiting.handler });
    const run = refusalOf(closing.execute(ENTITIES));
    await waiting.reached;
    await closing.close();
    expect((await run).message).not.toBe("");
  });
});

test("nothing a server repeats brings a secret or a signature back", async () => {
  const connection = { authMethod: "sas", password: SAS };
  const repeating: Handler = ({ query }) => refusalXml(400, "InvalidInput", `You sent ${query} and ${SAS}.`);
  const all: Answers = {
    containers: repeating,
    blobs: repeating,
    entities: repeating,
    tables: repeating,
    peek: repeating,
  };
  const { execute, tree } = await session(all, { connection });
  const said = await Promise.all([
    refusalOf(execute(ENTITIES)),
    refusalOf(execute({ blobs: { container: "trial" } })),
    refusalOf(execute({ messages: { queue: "jobs" } })),
    tree({ action: "count", container: [] }),
  ]);
  const text = JSON.stringify(said);
  for (const form of [SIGNATURE, encodeURIComponent(SIGNATURE)]) expect(text).not.toContain(form.slice(0, 12));
});
