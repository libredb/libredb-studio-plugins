/**
 * The served record against an archive on a real socket: each call Studio makes with the exact requests it sends, what
 * ends one, and what may never happen: a request that is no read, a study asked for that no person asked for, and the
 * credential in anything told.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { BASIC, PASSWORD, SECRET, SIGN_IN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { studies, study } from "../helpers/elements";
import { ANY, type FakeServer, fakeServer, type Handler, refusing } from "../helpers/fake-server";
import { callContext, type CallOptions, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TRIAL = "GET /dicom-web/studies?StudyInstanceUID=2.25.0&limit=1";
const SEARCH = "GET /studies?PatientSex=F";
const SEARCHES = "GET /dicom-web/studies?PatientSex=F&limit=200";
const FURTHER = `${SEARCHES}&offset=`;
/** What is left of a short answer, which is asked for without a limit. */
const REST = "GET /dicom-web/studies?PatientSex=F";
const SERIES = "GET /dicom-web/studies/2.25.9.1/series?limit=200";
const METADATA = "GET /dicom-web/studies/2.25.9.1/metadata";
const ROWS = studies(2, { PatientSex: "F" });
const SHOWN = ROWS.map((_, at) => ({
  StudyInstanceUID: `2.25.9.${at + 1}`,
  PatientID: `P-${at + 1}`,
  PatientSex: "F",
}));

const ANSWERS: Readonly<Record<string, Handler>> = {
  [TRIAL]: { status: 204, body: "" },
  [SEARCHES]: { body: ROWS },
  [`${REST}&offset=1`]: { body: ROWS.slice(1) },
  [SERIES]: { body: [] },
  [METADATA]: { body: ROWS.slice(0, 1) },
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
  const check = async () => record.testConnection?.check?.(handle, callContext());
  const health = () => record.health(handle, callContext());
  const execute = (text: string, rest: Partial<ExecuteRequest> = {}, options: CallOptions = {}) =>
    record.console.execute(handle, { statement: text, page: { limit: 501, offset: 0 }, ...rest }, callContext(options));
  const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
  return { server, tree, check, health, execute, cancel, close };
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
  test("asks for a study that does not exist, with the sign-in, and states no version", async () => {
    const server = await serving();
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    await record.close(handle, callContext());
    expect(serverVersion).toBeUndefined();
    expect(server.asked()).toEqual([TRIAL]);
    expect(server.requests[0]?.headers.authorization).toBe(BASIC);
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
      expect(server.requests.splice(0).map(({ headers }) => headers.authorization)).toEqual([header]);
    }
    expect(tokens.asked()).toEqual(["POST /token"]);
  });

  test("a wrong password fails it, and its sockets are closed", async () => {
    const server = await serving({ [TRIAL]: refusing(401) });
    const refused = await refusalOf(served().open(openContext(server.port)));
    expect(refused.kind).toBe("authentication");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
    expect(server.asked()).toEqual([TRIAL]);
  });

  test("where no archive is says so", async () => {
    for (const answer of [refusing(404), { body: "<html>" }, { body: { ok: true } }]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its own.
      const server = await serving({ [TRIAL]: answer });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(served().open(openContext(server.port)))).toEqual({
        kind: "connection",
        message: "No DICOMweb archive answers at this address. Check Host, Port and Base path.",
      });
    }
  });

  test("it takes thirty seconds at the most, whatever more the call allows", async () => {
    const server = await serving();
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const record = served();
      const { handle } = await record.open(openContext(server.port, { deadlineMs: 120_000 }));
      await record.close(handle, callContext());
      const given = timeout.mock.calls.map(([ms]) => ms);
      expect(given).toHaveLength(1);
      for (const ms of given) expect(ms).toBeWithin(29_000, 30_001);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving();
    const openings: readonly Opening[] = [
      { connection: { host: "archive.example" } },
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
    const server = await serving({ [TRIAL]: () => void stop.abort() as undefined });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("no study is asked for before a person asks", () => {
  test("by the tree, which sends nothing", async () => {
    const { server, tree } = await session();
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toEqual({ counts: { level: { count: 3 } } });
    expect(await tree({ action: "list", container: [], kind: "level" })).toMatchObject({ objects: { length: 3 } });
    expect(await tree({ action: "describe", path: ["studies"], kind: "level" })).toMatchObject({
      detail: { columns: { length: 13 } },
    });
    expect(await tree({ action: "describeMany", container: [], kind: "level" })).toMatchObject({
      details: { length: 3 },
    });
    expect(server.asked()).toEqual([TRIAL]);
  });

  test("by the health and the test of a connection", async () => {
    const { server, health, check } = await session();
    expect((await health()).description).toBe("DICOMweb");
    expect(await check()).toEqual({ cautions: [] });
    expect(server.asked()).toEqual([TRIAL, TRIAL]);
  });
});

test("the test of a connection says that an archive passes over a filter", async () => {
  const server = await serving({ [TRIAL]: { body: [study(7)] } });
  const record = served();
  const { handle } = await record.open(openContext(server.port));
  const check = await record.testConnection?.check?.(handle, callContext());
  await record.close(handle, callContext());
  expect(check?.cautions.map(({ id }) => id)).toEqual(["passes-over-filters"]);
});

test("every request of it is a GET without a body, and a text that is none of its nine is not sent", async () => {
  const { server, execute } = await session();
  expect(await rowsOf(await execute(SEARCH))).toEqual(SHOWN);
  expect(await rowsOf(await execute("/studies/2.25.9.1/series"))).toEqual([]);
  expect(await rowsOf(await execute("/studies/2.25.9.1/metadata"))).toEqual(SHOWN.slice(0, 1));
  const refused = [
    "DELETE /studies/2.25.9.1",
    "POST /studies",
    "PUT /studies/2.25.9.1",
    "GET /studies/2.25.9.1",
    "GET /studies/2.25.9.1/rendered",
    "GET /studies\nDELETE /studies/2.25.9.1",
    "GET /studies?Manufacturer=x",
    "GET ../admin",
    "",
  ];
  for (const text of refused) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time.
    expect(await refusalOf(execute(text))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  expect(server.asked().slice(1)).toEqual([SEARCHES, `${REST}&offset=1`, SERIES, METADATA]);
  expect(new Set(server.requests.map(({ text }) => text))).toEqual(new Set([""]));
});

test("a search whose filter was passed over shows nothing of the answer", async () => {
  const { execute } = await session({ [SEARCHES]: { body: [...ROWS, study(3, { PatientSex: "M" })] } });
  expect(await refusalOf(execute(SEARCH))).toEqual({
    kind: "database",
    message:
      "The archive passed over PatientSex: 1 of the 3 studies it answered has another one than was asked for. Nothing of them is shown.",
  });
});

test("a search answers what there is to say beside its rows", async () => {
  const headers = { warning: '299 archive.test "The list of P-1 was cut"' };
  const { execute } = await session({
    [SEARCHES]: { body: [study(1)], headers },
    [REST]: { body: [study(1)] },
  });
  const { results, warnings } = await execute(SEARCH);
  expect(warnings?.map(({ message }) => message)).toEqual(["The archive says: The list of P-1 was cut"]);
  const [source] = results;
  await source?.next({ maxRows: 10, maxBytes: 1_048_576, measure: () => 1 });
  await source?.next({ maxRows: 10, maxBytes: 1_048_576, measure: () => 1 });
  expect((await source?.close())?.warnings?.map(({ message }) => message)).toEqual([
    "1 study of this result does not state PatientSex, which was asked for. Only the archive's word says that they fit.",
  ]);
});

describe("a result of many pages", () => {
  const COUNT = 1_200;
  const ALL = studies(COUNT, { PatientSex: "F" });
  async function paging() {
    const opened = await session();
    const { answers } = opened.server;
    answers.delete(SEARCHES);
    answers.delete(`${REST}&offset=1`);
    answers.set(ANY, ({ target }) => {
      const asked = new URL(target.slice(4), "http://archive.test").searchParams;
      const offset = Number(asked.get("offset") ?? 0);
      return { body: ALL.slice(offset, offset + Number(asked.get("limit") ?? COUNT)) };
    });
    return opened;
  }

  test("goes on behind the last row, in answers of two hundred", async () => {
    const { execute, server } = await paging();
    const ids: unknown[] = [];
    for (let offset = 0; offset < COUNT; offset += 500) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const rows = await rowsOf(await execute(SEARCH, { page: { limit: 501, offset } }));
      ids.push(...rows.slice(0, 500).map(({ PatientID }) => PatientID));
    }
    expect(ids).toEqual(Array.from({ length: COUNT }, (_, at) => `P-${at + 1}`));
    const asked = server.asked().slice(1);
    expect([asked[0], asked[1]]).toEqual([SEARCHES, `${FURTHER}199`]);
    expect(asked.length).toBeLessThan(10);
  });

  test("a later page that fails is told as a call's failure is, without the archive's copy of the credential", async () => {
    const { execute, server } = await paging();
    const { results: opened } = await execute(SEARCH, { page: { unlimited: true } });
    const pull = () => opened[0]!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(200);
    server.answers.set(`${FURTHER}199`, refusing(500, `sent ${PASSWORD}`));
    const refused = await refusalOf(pull());
    expect(refused.kind).toBeString();
    expect(refused.message).not.toContain(PASSWORD);
    await opened[0]!.close();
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
      message: "The archive did not answer within 1 second.",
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

describe("the credential", () => {
  const forms = [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), BASIC.slice(6)];

  /** Everything each call answers or throws, from an archive that gives `answer` for every request after the open. */
  async function told(answer: Handler): Promise<string> {
    const changed = Object.fromEntries(Object.keys(ANSWERS).map((target) => [target, answer]));
    const { tree, check, health, execute, server, close } = await session(changed);
    const calls: (() => Promise<unknown>)[] = [
      () => tree({ action: "describeMany", container: [], kind: "level" }),
      () => execute(SEARCH),
      () => execute("/studies/2.25.9.1/series"),
      () => execute("/studies/2.25.9.1/metadata"),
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
    expect(server.requests.length).toBe(5);
    await close();
    return seen.join("\n");
  }

  const holdsNone = (text: string) => {
    for (const form of forms) {
      expect(text).not.toContain(form);
      expect(text).not.toContain(JSON.stringify(form).slice(1, -1));
    }
  };

  test.each([400, 401, 403, 404, 414, 422, 429, 500, 503])(
    "is in nothing told of an archive that repeats it with %d",
    async (status) => {
      holdsNone(await told(refusing(status, `sent ${forms.join(" and ")}`)));
    },
  );

  test("is in no row and no warning of an archive that repeats it in each", async () => {
    const said = `sent ${PASSWORD}`;
    holdsNone(await told({ body: [study(1, { PatientSex: "F", PatientID: said })] }));
    const warning = `299 archive.test "${said.replaceAll('"', '\\"')}"`;
    const { execute } = await session({
      [SEARCHES]: { body: [], headers: { warning } },
      [REST]: { body: [] },
    });
    const { warnings } = await execute(SEARCH);
    expect(warnings?.[0]?.message).toStartWith("The archive says: (the server's text was withheld");
    holdsNone(JSON.stringify(warnings));
  });

  test("is never sent where there is none", async () => {
    const server = await serving({ [TRIAL]: refusing(401) });
    const connection = { authMethod: "none", user: "", password: "" };
    expect((await refusalOf(served().open(openContext(server.port, { connection })))).kind).toBe("authentication");
    for (const { headers } of server.requests) expect(headers).not.toHaveProperty("authorization");
    expect(SIGN_IN.authMethod).toBe("basic");
  });
});
