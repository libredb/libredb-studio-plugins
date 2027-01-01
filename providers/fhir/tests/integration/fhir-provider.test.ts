/**
 * The served record against a server on a real socket: each call Studio makes with the exact requests it sends, what
 * ends one, and what may never happen: a request that is no read, a record asked for that no person asked for, and the
 * credential in anything told.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { searchset } from "../helpers/bundles";
import { BASIC, PASSWORD, SECRET, SIGN_IN } from "../helpers/credentials";
import { statement } from "../helpers/descriptions";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, type Handler, outcome } from "../helpers/fake-server";
import { callContext, type CallOptions, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DESCRIPTION = "GET /fhir/metadata";
const COUNTS = "POST /fhir/Organization/_search";
const SEARCHES = "POST /fhir/Patient/_search";
const RECORD = "GET /fhir/Patient/p1";
const HISTORY = "GET /fhir/Patient/p1/_history";
const VERSION = "GET /fhir/Patient/p1/_history/1";
const OPENED = [DESCRIPTION, COUNTS];
const PATIENT = { resourceType: "Patient", id: "p1", meta: { versionId: "1" }, gender: "female" };
const SEARCH = "GET Patient?gender=female";

const ANSWERS: Readonly<Record<string, Handler>> = {
  [DESCRIPTION]: { body: statement() },
  [COUNTS]: { body: searchset({ total: 3 }) },
  [SEARCHES]: { body: searchset({ ids: ["a", "b"] }) },
  [RECORD]: { body: PATIENT },
  [VERSION]: { body: PATIENT },
  [HISTORY]: {
    body: {
      resourceType: "Bundle",
      type: "history",
      entry: [{ resource: PATIENT, request: { method: "PUT", url: "Patient/p1" } }],
    },
  },
};

async function serving(changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...ANSWERS, ...changed });
  cleanups.push(() => server.close());
  return server;
}

/** A session, whose server answers `changed` from the open on. */
async function session(changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving();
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
    record.objects?.source?.(handle, { path, kind: "resource" }, callContext());
  const check = async () => record.testConnection?.check?.(handle, callContext());
  const health = () => record.health(handle, callContext());
  const execute = (text: string, rest: Partial<ExecuteRequest> = {}, options: CallOptions = {}) =>
    record.console.execute(handle, { statement: text, page: { limit: 501, offset: 0 }, ...rest }, callContext(options));
  const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
  return { server, tree, source, check, health, execute, cancel, close };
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

describe("open", () => {
  test("asks for the description and a number, with the sign-in, and answers what the server is", async () => {
    const server = await serving();
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    await record.close(handle, callContext());
    expect(serverVersion).toBe("Test Server 1.2 (FHIR 4.0.1)");
    expect(server.asked()).toEqual(OPENED);
    expect(server.requests.map(({ text }) => text)).toEqual(["", "_summary=count"]);
    for (const { headers } of server.requests) expect(headers.authorization).toBe(BASIC);
  });

  test("signs in with a token and with OAuth2 client credentials", async () => {
    const tokens = await fakeServer({
      "POST /token": { body: { access_token: "made-up-token-1", token_type: "Bearer", expires_in: 600 } },
    });
    cleanups.push(() => tokens.close());
    const server = await serving();
    const ways = [
      [{ authMethod: "bearer", user: "", password: SECRET }, `Bearer ${SECRET}`],
      [
        {
          authMethod: "oauth",
          user: "client-1",
          password: SECRET,
          tokenUrl: `http://127.0.0.1:${tokens.port}/token`,
        },
        "Bearer made-up-token-1",
      ],
    ] as const;
    for (const [connection, header] of ways) {
      const record = served();
      // oxlint-disable-next-line no-await-in-loop -- one connection after another.
      const { handle } = await record.open(openContext(server.port, { connection }));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await record.close(handle, callContext());
      expect(server.requests.splice(0).map(({ headers }) => headers.authorization)).toEqual([header, header]);
    }
    expect(tokens.asked()).toEqual(["POST /token"]);
  });

  test("a wrong password fails it, though the description is given to everyone, and its sockets are closed", async () => {
    const server = await serving({ [COUNTS]: outcome(401) });
    const refused = await refusalOf(served().open(openContext(server.port)));
    expect(refused.kind).toBe("authentication");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
    expect(server.asked()).toEqual(OPENED);
  });

  test("its requests take thirty seconds together, whatever more the call allows", async () => {
    const server = await serving();
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const record = served();
      const { handle } = await record.open(openContext(server.port, { deadlineMs: 120_000 }));
      await record.close(handle, callContext());
      const given = timeout.mock.calls.map(([ms]) => ms);
      expect(given).toHaveLength(2);
      for (const ms of given) expect(ms).toBeWithin(29_000, 30_001);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving();
    const openings: readonly Opening[] = [
      { connection: { host: "fhir.example" } },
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
    const server = await serving({ [DESCRIPTION]: () => void stop.abort() as undefined });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("no record is asked for before a person asks", () => {
  test("by the tree, which sends nothing but for a source", async () => {
    const { server, tree, source } = await session();
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toEqual({ counts: { resource: { count: 4 } } });
    expect(await tree({ action: "list", container: [], kind: "resource" })).toMatchObject({ objects: { length: 4 } });
    expect(await tree({ action: "describe", path: ["Patient"], kind: "resource" })).toMatchObject({
      detail: { columns: expect.any(Array) },
    });
    expect(await tree({ action: "describeMany", container: [], kind: "resource" })).toMatchObject({
      details: { length: 4 },
    });
    expect(server.asked()).toEqual(OPENED);
    expect((await source(["Patient"]))?.parts).toHaveLength(1);
    expect(server.asked()).toEqual([...OPENED, DESCRIPTION]);
  });

  test("by the health and the test of a connection, which ask for numbers", async () => {
    const { server, health, check } = await session();
    expect((await health()).description).toBe("Test Server 1.2 (FHIR 4.0.1)");
    expect((await check())?.cautions.map(({ id }) => id)).toEqual(["passes-over-filters"]);
    expect(server.requests.slice(2).map(({ target, text }) => [target, text])).toEqual([
      [COUNTS, "_summary=count"],
      [COUNTS, "libredb-unknown-filter=1&_summary=count"],
    ]);
  });
});

test("every request of it is a read, and a search is the only one with a body", async () => {
  const { server, execute } = await session();
  const texts = [SEARCH, "Patient/p1", "GET Patient/p1/_history", "GET Patient/p1/_history/1"];
  for (const text of texts) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time.
    expect((await rowsOf(await execute(text))).length).toBeGreaterThan(0);
  }
  const refused = [
    "DELETE Patient/p1",
    "POST Patient",
    "PUT Patient/p1",
    "PATCH Patient/p1",
    "GET Patient/$everything",
    "GET Patient/p1\nDELETE Patient/p1",
    "GET Patient?nope=1",
    "GET ../admin",
    "",
  ];
  for (const text of refused) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await refusalOf(execute(text))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  expect(server.asked().slice(2)).toEqual([SEARCHES, RECORD, HISTORY, VERSION]);
  expect(server.requests.filter(({ text }) => text !== "").map(({ target }) => target)).toEqual([COUNTS, SEARCHES]);
});

test("a search answers its records with what they hold, and what there is to say", async () => {
  const entries = [{ resource: PATIENT, search: { mode: "match" } }, outcomeEntry("The server left something out")];
  const { execute } = await session({ [SEARCHES]: { body: searchset({ entries }) } });
  const answer = await execute(SEARCH);
  expect(answer.warnings?.map(({ message }) => message)).toEqual([
    expect.stringContaining("The server left something out"),
  ]);
  expect(await rowsOf(answer)).toEqual([PATIENT as never]);
});

function outcomeEntry(diagnostics: string) {
  const issue = [{ severity: "warning", code: "processing", diagnostics }];
  return { resource: { resourceType: "OperationOutcome", issue }, search: { mode: "outcome" } };
}

describe("a result of many pages", () => {
  const COUNT = 1_200;
  const FURTHER = "GET /fhir?_getpages=x&at=";
  /** The server's page from `at`, whose next one stands at an address of its own. */
  const pageFrom = (at: number, port: number) => ({
    body: searchset({
      ids: Array.from({ length: Math.min(500, COUNT - at) }, (_, each) => at + each),
      ...(at + 500 < COUNT ? { next: `http://127.0.0.1:${port}/fhir?_getpages=x&at=${at + 500}` } : {}),
    }),
  });
  async function paging() {
    const opened = await session();
    const { answers, port } = opened.server;
    answers.set(SEARCHES, pageFrom(0, port));
    for (let at = 500; at < COUNT; at += 500) answers.set(`${FURTHER}${at}`, pageFrom(at, port));
    return opened;
  }

  test("goes on behind the last row, one request for a page of the server", async () => {
    const { execute, server } = await paging();
    const ids: unknown[] = [];
    for (let offset = 0; offset < COUNT; offset += 500) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const rows = await rowsOf(await execute(SEARCH, { page: { limit: 501, offset } }));
      ids.push(...rows.slice(0, 500).map(({ id }) => Number(id)));
    }
    expect(ids).toEqual(Array.from({ length: COUNT }, (_, at) => at));
    expect(server.asked().slice(2)).toEqual([SEARCHES, `${FURTHER}500`, `${FURTHER}1000`]);
  });

  test("a later page that fails is told as a call's failure is, without the server's copy of the credential", async () => {
    const { execute, server } = await paging();
    const { results: opened } = await execute(SEARCH, { page: { unlimited: true } });
    const pull = () => opened[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(500);
    server.answers.set(`${FURTHER}500`, outcome(410, `sent ${PASSWORD}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBeString();
    expect(refused.message).not.toContain(PASSWORD);
    await opened[0]!.close();
  });

  test("a place the server states at another address is asked at the one of the connection", async () => {
    const elsewhere = await serving();
    const { execute, server } = await session();
    server.answers.set(SEARCHES, {
      body: searchset({ ids: [1], next: `http://127.0.0.1:${elsewhere.port}/fhir?_getpages=x` }),
    });
    const { results } = await execute(SEARCH);
    const pull = () => results[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(1);
    server.answers.set("GET /fhir?_getpages=x", { body: searchset({ ids: [2] }) });
    expect(await pull()).toMatchObject({ rows: { length: 1 }, done: true });
    expect(elsewhere.sockets.dialled).toBe(0);
  });
});

describe("what ends a run", () => {
  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, cancel } = await session({ [SEARCHES]: handler });
    const run = refusalOf(execute(SEARCH, { runId: "run-1" }));
    await reached;
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(SEARCH, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("the statement timeout, its call's deadline and its session", async () => {
    const { handler } = stalling();
    const late = await session({ [SEARCHES]: handler }, { statementTimeoutMs: 100 });
    expect(await refusalOf(late.execute(SEARCH))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const { execute } = await session({ [SEARCHES]: handler });
    const started = performance.now();
    expect((await refusalOf(execute(SEARCH, {}, { deadlineMs: 200 }))).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session({ [SEARCHES]: held.handler });
    const run = refusalOf(closed.execute(SEARCH));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("connection");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving({ [SEARCHES]: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: SEARCH, page: { unlimited: true } } as const;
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

describe("the credential", () => {
  const forms = [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), BASIC.slice(6)];

  /** Everything each call answers or throws, from a server that gives `answer` for every request after the open. */
  async function told(answer: Handler): Promise<string> {
    const changed = Object.fromEntries(Object.keys(ANSWERS).map((target) => [target, answer]));
    const { tree, source, check, health, execute, server, close } = await session(changed);
    const calls: (() => Promise<unknown>)[] = [
      () => tree({ action: "describeMany", container: [], kind: "resource" }),
      () => source(["Patient"]),
      () => execute(SEARCH),
      () => execute("Patient/p1"),
      () => execute("Patient/p1/_history"),
      () => execute("Patient/p1/_history/1"),
      health,
      check,
    ];
    const seen: string[] = [];
    for (const call of calls) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time, as a user makes them.
      const said = await call().catch((error: unknown) => {
        const { message, stack, cause } = error as Error;
        return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
      });
      // A result's rows are read, since they are no part of its JSON.
      const results = (said as { results?: unknown[] } | undefined)?.results;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      seen.push(JSON.stringify(results === undefined ? said : [said, await rowsOf(said as never)]));
    }
    expect(server.requests.length).toBe(2 + calls.length - 1);
    await close();
    return seen.join("\n");
  }

  const holdsNone = (text: string) => {
    for (const form of forms) {
      expect(text).not.toContain(form);
      expect(text).not.toContain(JSON.stringify(form).slice(1, -1));
    }
  };

  test.each([400, 401, 403, 404, 410, 422, 429, 500, 503])(
    "is in nothing told of a server that repeats it with %d",
    async (status) => {
      holdsNone(await told(outcome(status, `sent ${forms.join(" and ")}`)));
    },
  );

  test("is in no row and no source of a server that repeats it in every element", async () => {
    const said = `sent ${PASSWORD}`;
    const note = { resource: { ...PATIENT, language: said }, search: { mode: "match" } };
    holdsNone(await told({ body: searchset({ entries: [note, outcomeEntry(said)] }) }));
    holdsNone(await told({ body: { ...PATIENT, language: said } }));
    holdsNone(await told({ body: statement({ software: { name: said, version: said } }) }));
  });

  test("is never sent where there is none", async () => {
    const server = await serving({ [COUNTS]: outcome(401) });
    const connection = { authMethod: "none", user: "", password: "" };
    expect((await refusalOf(served().open(openContext(server.port, { connection })))).kind).toBe("authentication");
    for (const { headers } of server.requests) expect(headers).not.toHaveProperty("authorization");
    expect(SIGN_IN.authMethod).toBe("basic");
  });
});
