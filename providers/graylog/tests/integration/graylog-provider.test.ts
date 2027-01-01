/**
 * The served record against a server that answers what Graylog 6.0.14 and 7.2.3 were captured to answer: each call Studio
 * makes, and what may never leave the package: a password, and a word of a server that repeats what it was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { failureOf, refusalOf as refusalOfAnswer } from "../../src/refusals";
import type { ApiRequest } from "../../src/routes";
import { isoMillis } from "../../src/times";
import { CAPTURES, capturedAnswers, VERSIONS, type Version } from "../helpers/captures";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, htmlAnswer, ok } from "../helpers/fake-server";
import { searchAnswer, searchOf } from "../helpers/scripted";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";
import { statementsOf } from "../helpers/statements";

const NEWEST = "7.2.3";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(version: Version, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(version), ...changed }, { signIn: true });
  cleanups.push(() => server.close());
  return server;
}

async function session(version: Version = NEWEST, changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving(version);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  for (const [route, handler] of Object.entries(changed)) server.answers.set(route, handler);
  server.requests.length = 0;
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object): Promise<unknown> =>
    record.objects?.tree?.(handle, request as never, callContext());
  const panel = async (each: string) =>
    record.monitoring?.panel?.(handle, { panel: each } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext());
  const check = async () => record.testConnection?.check?.(handle, callContext());
  return { server, record, handle, tree, panel, execute, check, close };
}

const SHOP = "source:shop";
const STREAM = "6b371bce449fd658c3ae41f6";

/** A handler of searches that answers `of` what was asked for. */
const searching =
  (of: (asked: ReturnType<typeof searchOf>) => object): Handler =>
  ({ body }) => {
    const request: ApiRequest = { route: "search", body: body ?? {} };
    return ok(searchAnswer(request, of(searchOf(request))));
  };

/** A store of `count` messages, the newest one a millisecond before the end of the range that is asked for first. */
function storeOf(count: number): Handler {
  let end: number | undefined;
  return searching(({ from, to, type }) => {
    end ??= Date.parse(to);
    const last = end;
    const inside = Array.from({ length: count }, (_, at) => ({ ms: last - 1 - at, text: `message ${at}` })).filter(
      ({ ms }) => ms >= Date.parse(from) && ms < Date.parse(to),
    );
    const [offset, limit] = [Number(type.offset), Number(type.limit)];
    return {
      messages: inside.slice(offset, offset + limit).map(({ ms, text }) => ({
        index: "graylog_0",
        message: { _id: text, timestamp: isoMillis(ms), message: text, source: "shop" },
      })),
      total_results: inside.length,
    };
  });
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
  test.each(VERSIONS)("asks a server of %s for what it is, once", async (version) => {
    const server = await serving(version);
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    cleanups.push(() => record.close(handle, callContext()));
    expect(server.asked().toSorted()).toEqual(["system"]);
    expect(serverVersion).toBe(version);
    const { description, roundTripMs } = await record.health(handle, callContext());
    expect(description).toBe(`Graylog ${version}`);
    expect(roundTripMs).toBeGreaterThanOrEqual(0);
  });

  test("a wrong password does not", async () => {
    const server = await serving(NEWEST);
    const wrong = served().open(openContext(server.port, { connection: { password: "other" } }));
    expect(await refusalOf(wrong)).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name, the password or the token. Check User and Password, or the token.",
    });
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets.open).toBe(0);
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving(NEWEST);
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { user: "a:b" } },
      { connection: { host: "logs.example" } },
      { egress: null },
    ];
    for (const opening of openings) {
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
      system: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("the tree, the overview and the check", () => {
  test.each(VERSIONS)("of a server of %s", async (version) => {
    const { tree, panel, check } = await session(version);
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    const { objects } = (await tree({ action: "list", container: [], kind: "stream" })) as {
      objects: { path: string[]; name: string }[];
    };
    expect(objects.map(({ name }) => name)).toEqual(["Bank", "Default Stream", "Shop"]);
    expect(await tree({ action: "count", container: [] })).toEqual({ counts: { stream: { count: 3 } } });
    const { detail } = (await tree({ action: "describe", path: objects[2]?.path, kind: "stream" })) as {
      detail: { columns: { name: string; type: string }[] };
    };
    const types = new Map(detail.columns.map(({ name, type }) => [name, type]));
    expect(["time", "line", "source", "took_ms", "part"].map((name) => types.get(name))).toEqual([
      "date",
      "string",
      "string",
      "long",
      "float",
    ]);
    const { overview } = (await panel("overview")) as { overview: { metrics: object[] } };
    expect(overview).toMatchObject({ version, tableCount: 3 });
    expect(overview.metrics).toContainEqual({ id: "storage", label: "Storage", value: "green" });
    expect(overview.metrics).toHaveLength(4);
    expect(await check()).toEqual({ cautions: [] });
  });

  test("another panel is not served", async () => {
    const { panel } = await session();
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

describe("the console", () => {
  test.each(VERSIONS)("reads the messages of a server of %s", async (version) => {
    const { execute } = await session(version);
    const statements = statementsOf(CAPTURES[version].now);
    const answer = await execute(statements["the newest messages"]);
    expect(answer.warnings).toEqual([
      {
        message:
          "The first 2 messages are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
      },
    ]);
    const rows = await rowsOf(answer);
    expect(rows.map(({ line, took_ms, source }) => [line, took_ms, source])).toEqual([
      ["order 2999", 199, "shop"],
      ["order 2998", 198, "shop"],
    ]);
    expect(rows[0]?.time).toBe(isoMillis(CAPTURES[version].now - 1_000));

    const odd = await rowsOf(await execute(statements["odd messages"]));
    expect(odd).toHaveLength(7);
    expect(odd.map(({ line }) => line)).toContain("an \u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m");
    expect(odd[0]).toMatchObject({ "time (2)": "noon", big: "9007199254740993", zip: "007", part: 1.5 });
    const both = await rowsOf(await execute(statements["messages of two index sets"]));
    expect(both.map(({ line }) => line).toSorted()).toEqual(["burst 0", "burst 0", "burst 1"]);
    expect(await rowsOf(await execute(statements["no message"]))).toEqual([]);
  });

  test.each(VERSIONS)("makes figures of a server of %s", async (version) => {
    const { execute } = await session(version);
    const statements = statementsOf(CAPTURES[version].now);
    const read = async (what: keyof typeof statements) => {
      const { results, warnings = [] } = await execute(statements[what]);
      const columns = results[0]?.columns.map(({ name }) => name);
      const rows = await rowsOf({ results, warnings } as never);
      return { columns, rows, said: warnings.length };
    };
    const paths = await read("groups of a field");
    expect(paths.columns).toEqual(["path", "count", "avg:took_ms", "card:region", "max:nosuch"]);
    expect(paths.rows).toHaveLength(7);
    expect(paths.rows.every((row) => row["card:region"] === 3 && !("max:nosuch" in row))).toBeTrue();
    const two = await read("groups of two fields");
    expect(two.rows.reduce((sum, { count }) => sum + (count as number), 0)).toBe(3_000);
    expect(two.rows[0]).toEqual({ severity: "info", count: 1_500 });
    expect(await read("no group")).toEqual({ columns: ["path", "count"], rows: [], said: 1 });
    expect((await read("figures without groups")).rows).toEqual([{ count: 0 }]);
    const latest = await read("latest values of a group");
    expect(latest.rows.map((row) => row["latest:message"])).toEqual(["order 2999", "order 2950"]);
    expect(latest.rows.every((row) => (row["latest:streams"] as unknown[]).length > 1)).toBeTrue();
    const steps = await read("figures by step");
    expect(steps.columns).toEqual(["time", "count", "max:took_ms"]);
    expect(steps.rows.reduce((sum, { count }) => sum + (count as number), 0)).toBe(3_000);
    expect((await read("groups by step")).columns).toEqual(["time", '{severity="info"}', '{severity="error"}']);
  });

  test("a page and the next one, and a page nobody read up to", async () => {
    const { execute } = await session(NEWEST, { search: storeOf(1_200) });
    const lines: unknown[] = [];
    for (const offset of [0, 500, 1_000]) {
      const rows = await rowsOf(await execute(`# since=6h\n${SHOP}`, { page: { limit: 501, offset } }));
      lines.push(...rows.slice(0, 500).map(({ line }) => line));
    }
    expect(lines).toEqual(Array.from({ length: 1_200 }, (_, at) => `message ${at}`));
    const gone = execute("# since=6h\nsource:b", { page: { limit: 501, offset: 500 } });
    expect((await refusalOf(gone)).kind).toBe("offset-unsupported");
  });

  test("a text of the editor stays the value of query_string, whatever signs it has", async () => {
    const { execute, server } = await session(NEWEST, { search: storeOf(0) });
    const text = `${SHOP} AND "\\"}]}" OR $name$ AND a\\:b\r\n&limit=5?a=b#c \u{1f600}`;
    await execute(`# since=1h\n${text}`);
    const search = server.requests.find(({ route }) => route === "search");
    const request: ApiRequest = { route: "search", body: search?.body ?? {} };
    expect(searchOf(request)).toMatchObject({ query: text, streams: [], type: { limit: 101, offset: 0 } });
    expect(server.asked().toSorted()).toEqual(["search", "storage"]);
  });

  test("nothing but the first line's own names and values is sent", async () => {
    const { execute, server } = await session();
    for (const line of ["since=1h&x=1", "limit=1e9", "direction=up", "stream=bank", "since=1h since=2h", "step=0s"]) {
      expect(await refusalOf(execute(`# ${line}\n${SHOP}`))).toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("Nothing was sent."),
      });
    }
    expect(server.requests).toEqual([]);
  });

  test("a later page that fails is told as a call's failure is", async () => {
    const { execute, server } = await session(NEWEST, { search: storeOf(900) });
    const { results } = await execute(`# since=1h\n${SHOP}`);
    const pull = () => results[0]!.next({ maxRows: 100, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(100);
    server.answers.set("search", errorAnswer(403, "no"));
    expect((await refusalOf(pull())).kind).toBe("permission");
    await results[0]!.close();
  });
});

describe("a cancel", () => {
  test("ends its own run and no other, and asks the server for nothing", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle, server } = await session(NEWEST, { search: handler });
    const run = refusalOf(execute(SHOP, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(SHOP, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(server.asked().toSorted()).toEqual(["search", "storage"]);
  });

  test.each([
    ["the call's end alone", ["abort"]],
    ["the call's end, then a cancel", ["abort", "cancel"]],
    ["a cancel, then the call's end", ["cancel", "abort"]],
  ])("%s ends a table once", async (_what, steps) => {
    const { handler, reached } = stalling();
    const { record, handle } = await session(NEWEST, { search: handler });
    const stop = new AbortController();
    const request = { statement: "# since=1h groups=app\n*", page: { unlimited: true }, runId: "run-1" } as const;
    const run = refusalOf(record.console.execute(handle, request, callContext({ signal: stop.signal })));
    await reached;
    for (const step of steps) {
      if (step === "abort") stop.abort();
      else await record.console.cancel?.(handle, { runId: "run-1" }, callContext());
    }
    expect((await run).kind).toBe("cancelled");
    expect(await record.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });
  });
});

describe("a call's end", () => {
  test("is the statement timeout, its deadline or its session", async () => {
    const { handler } = stalling();
    const late = await session(NEWEST, { search: handler }, { statementTimeoutMs: 1_000 });
    expect((await refusalOf(late.execute(SHOP))).kind).toBe("timeout");

    const { record, handle } = await session(NEWEST, { search: handler });
    const started = performance.now();
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const ended = refusalOf(record.console.execute(handle, request, callContext({ deadlineMs: 200 })));
    expect((await ended).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { search: held.handler });
    const run = refusalOf(closed.execute(SHOP));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("names the time the call had, and not what was left of it for the last request", async () => {
    const { record, handle } = await session(NEWEST, {
      search: (request, response) => {
        const answer = storeOf(900) as Extract<Handler, (...args: never[]) => unknown>;
        // The first is answered late, and the one behind it never.
        if (searchOf({ route: "search", body: request.body ?? {} }).type.limit === 101) {
          setTimeout(() => response.end(JSON.stringify(answer(request, response)?.body)), 700);
        }
        return undefined;
      },
    });
    const request = { statement: SHOP, page: { limit: 501, offset: 0 } } as const;
    const answer = await record.console.execute(handle, request, callContext({ deadlineMs: 1_600 }));
    expect((await refusalOf(rowsOf(answer))).message).toBe("The server did not answer within 2 seconds.");
  });

  test("opens no socket for the requests that were waiting for one", async () => {
    const server = await serving(NEWEST, { search: () => undefined, storage: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The one of the open, and the four that may be out at once.
    while (server.requests.length < 5) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

const UNREADABLE =
  "Graylog cannot read this query. A quote, a bracket or an operator may be left over, or it has more parts than the storage takes. A word that begins with * or ? is taken only where Graylog is set to allow it.";
/** What each captured refusal is told as, with the id of a stream as `<id>`. */
const REFUSED: Readonly<Record<string, string>> = {
  "a stream of others": "This sign-in may not read the stream <id>.",
  "two streams of others": "This sign-in may not read these streams: <id>, <id>.",
  "a bracket left open": UNREADABLE,
  "a range left open": UNREADABLE,
  "a word that begins with a star": UNREADABLE,
  "more parts than the storage takes": "The query has more parts than the storage takes.",
  "a figure over text": "avg needs a field of numbers, and path is text in one of the indices.",
  "a group by full text":
    "Graylog cannot group by one of these fields: a field of full text, such as message, has no groups.",
  "too many steps and groups":
    "These groups and steps make more than the 65535 rows the storage takes. Take a longer step, a shorter range or fewer groups.",
  "a wrong password":
    "The server refused the user name, the password or the token. Check User and Password, or the token.",
  "a sign-in without a stream": "This sign-in may read no stream. Ask for a stream to be shared with it.",
  "another path": "The answer is not one of Graylog. Check Host, Port and Path prefix.",
  "a header that is taken out":
    "A gateway in front of Graylog takes out the header X-Requested-By, which Graylog asks for.",
  "a range that is too long": "Graylog is set to search a shorter range only. Write a shorter one in the first line.",
  "a member nobody knows":
    "Graylog did not take the form of this request. This version may be too new or too old for the provider.",
};
const REFUSALS = VERSIONS.flatMap((version) =>
  Object.entries(CAPTURES[version].refusals).map(([what, captured]) => [version, what, captured] as const),
);

/** What one version says with fewer words than the other. */
const SHORTER: Readonly<Record<string, string>> = {
  "6.0.14 more parts than the storage takes": UNREADABLE,
  "7.2.3 too many steps and groups": "Graylog ended the search and gave no reason.",
};

test.each(VERSIONS)("each refusal is captured of %s", (version) => {
  expect(Object.keys(CAPTURES[version].refusals).toSorted()).toEqual(Object.keys(REFUSED).toSorted());
});

test.each(REFUSALS)("%s refuses %s in one short sentence", (version, what, { status, type, text }) => {
  const context = { request: { route: "search" }, basePath: "", secretForms: [] } as const;
  const error =
    status === 200
      ? failureOf(text.startsWith("{") ? JSON.parse(text) : text, context)
      : refusalOfAnswer({ status, contentType: type, text }, context);
  expect(error?.message.replace(/\b[0-9a-f]{24}\b/g, "<id>")).toBe(
    SHORTER[`${version} ${what}`] ?? (REFUSED[what] as string),
  );
});

test.each([
  ["a user", {}, [PASSWORD, BASIC]],
  ["a token", { user: "", password: TOKEN }, [TOKEN]],
])(
  "the sign-in of %s is in nothing that is answered or refused, when a server repeats it",
  async (_who, connection, secrets) => {
    const forms = [...secrets, ...secrets.map(encodeURIComponent)];
    const said = `sent ${forms.join(" and ")}`;
    const list = [{ id: STREAM, title: said, name: said, type: { type: said }, [said]: said }];
    const holding = { streams: list, version: said, status: said, shards: list, results: { q: said }, execution: said };
    const failed = { execution: { done: true }, results: { q: { errors: [{ description: said }] } } };
    const repeating: Handler[] = [
      ...[400, 401, 403, 404, 413, 429, 500, 504].map((status) => errorAnswer(status, said)),
      { status: 403, body: { type: "MissingStreamPermission", message: said, streams: [said] } },
      { body: holding },
      { body: list },
      { body: failed },
      { body: said },
      searching(({ from }) => ({
        messages: [{ index: said, message: { _id: said, timestamp: from, message: said } }],
        total_results: 1,
        rows: [{ source: "leaf", key: [said], values: [{ key: ["#"], value: 1 }] }],
        type: "pivot",
      })),
    ];
    for (const answer of repeating) {
      const server = await fakeServer(capturedAnswers(NEWEST));
      cleanups.push(() => server.close());
      const record = served();
      const { handle } = await record.open(openContext(server.port, { connection }));
      for (const route of server.answers.keys()) {
        if (typeof answer !== "function" || route === "search") server.answers.set(route, answer);
      }
      const path = [STREAM];
      const calls: (() => Promise<unknown> | undefined)[] = [
        ...["containers", "count", "list", "describe", "describeMany"].map(
          (action) => () =>
            record.objects?.tree?.(handle, { action, kind: "stream", container: [], path } as never, callContext()),
        ),
        () => record.console.execute(handle, { statement: SHOP, page: { unlimited: true } }, callContext()),
        () =>
          record.console.execute(
            handle,
            { statement: "# since=1h groups=app\n*", page: { unlimited: true } },
            callContext(),
          ),
        () => record.health(handle, callContext()),
        () => record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext()),
        () => record.testConnection?.check?.(handle, callContext()),
        () => served().open(openContext(server.port, { connection })),
      ];
      const seen: string[] = [];
      for (const call of calls) {
        const answered = await Promise.resolve(call()).catch((error: unknown) => {
          const { message, stack, cause } = error as Error;
          return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
        });
        seen.push(JSON.stringify(answered));
      }
      const text = seen.join("\n");
      for (const form of forms) expect(text).not.toContain(form);
      await record.close(handle, callContext());
    }
  },
);
