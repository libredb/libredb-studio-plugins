/**
 * The served record against a server that answers what Loki 3.0.0 and 3.7.11 were captured to answer: each call Studio
 * makes, and what may never leave the package: a password, and a word of a server that repeats what it was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { refusalOf as refusalOfAnswer } from "../../src/refusals";
import { isoNanos } from "../../src/times";
import { CAPTURES, capturedAnswers, VERSIONS, type Version } from "../helpers/captures";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, htmlAnswer, ok } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const NEWEST = "3.7.11";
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
  const { handle, serverVersion } = await record.open(openContext(server.port, opening));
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
  const source = async (...path: string[]) => record.objects?.source?.(handle, { path, kind: "value" }, callContext());
  const panel = async (each: string) =>
    record.monitoring?.panel?.(handle, { panel: each } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext());
  const check = async () => record.testConnection?.check?.(handle, callContext());
  return { server, serverVersion, record, handle, tree, source, panel, execute, check, close };
}

/** The hour before the capture, and a little more, as the first line states it. */
function rangeOf(version: Version): string {
  const now = BigInt(CAPTURES[version].now);
  return `from=${isoNanos(now - BigInt(3_600_000_000_000))} to=${isoNanos(now + BigInt(1_000_000_000))}`;
}

const SHOP = '{app="shop"}';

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
  test.each(VERSIONS)("asks a server of %s for labels and its version, once", async (version) => {
    const server = await serving(version);
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    cleanups.push(() => record.close(handle, callContext()));
    expect(server.asked().toSorted()).toEqual(["buildInfo", "labels"]);
    expect(serverVersion).toBe(version);
    const { description, roundTripMs } = await record.health(handle, callContext());
    expect(description).toBe(`Loki ${version}`);
    expect(roundTripMs).toBeGreaterThanOrEqual(0);
  });

  test("a gateway that keeps the version opens, and a wrong password does not", async () => {
    const narrow = await serving(NEWEST, { buildInfo: htmlAnswer(403) });
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(narrow.port));
    expect(serverVersion).toBeUndefined();
    expect((await record.health(handle, callContext())).description).toBe("Loki");
    await record.close(handle, callContext());

    const server = await serving(NEWEST);
    const wrong = served().open(openContext(server.port, { connection: { password: "other" } }));
    expect(await refusalOf(wrong)).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name, the password or the token.",
    });
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets.open).toBe(0);
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving(NEWEST);
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { tenant: "a:b" } },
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
      labels: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("the tree, the source, the overview and the check", () => {
  test.each(VERSIONS)("of a server of %s", async (version) => {
    const { tree, source, panel, check } = await session(version);
    const { containers } = (await tree({ action: "containers" })) as { containers: { name: string }[] };
    expect(containers.map(({ name }) => name)).toEqual(["app", "env", "namespace", "part", "service_name"]);
    const values = { container: ["app"], kind: "value" };
    const { objects } = (await tree({ action: "list", ...values })) as { objects: object[] };
    expect(objects).toHaveLength(9);
    expect(objects).toContainEqual({ path: ["app", "shop"], name: "shop", kind: "value" });
    expect(await tree({ action: "count", container: ["app"] })).toEqual({ counts: { value: { count: 9 } } });
    const { detail } = (await tree({ action: "describe", path: ["app", "shop"], kind: "value" })) as {
      detail: { columns: { name: string; type: string }[] };
    };
    const types = new Map(detail.columns.map(({ name, type }) => [name, type]));
    expect(["time", "line", "app", "ms", "path"].map((name) => types.get(name))).toEqual([
      "timestamp",
      "string",
      "label",
      "int",
      "string",
    ]);
    const parts = (await source("app", "shop"))?.parts;
    expect(parts?.map(({ id }) => id)).toEqual(["streams", "fields"]);
    const { overview } = (await panel("overview")) as { overview: { metrics: object[] } };
    expect(overview).toMatchObject({ version, tableCount: 25 });
    expect(overview.metrics).toContainEqual({ id: "labels", label: "Labels", value: 5 });
    expect(overview.metrics).toHaveLength(version === "3.0.0" ? 1 : 3);
    expect(await check()).toEqual({ cautions: [] });
  });

  test("a tenant nobody has is one without a label", async () => {
    const { answers } = CAPTURES[NEWEST];
    const { check, tree } = await session(NEWEST, { labels: { body: answers["a tenant nobody has"]?.body } });
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await check()).toMatchObject({ cautions: [{ id: "nothing-there" }] });
  });

  test("another panel is not served", async () => {
    const { panel } = await session();
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

describe("the console", () => {
  test.each(VERSIONS)("reads the lines of a server of %s", async (version) => {
    const { execute, server } = await session(version);
    const range = rangeOf(version);
    const answer = await execute(`# ${range} limit=2\n${SHOP} | json`);
    expect(answer.warnings).toEqual([
      {
        message:
          "The first 2 lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
      },
    ]);
    const rows = await rowsOf(answer);
    expect(rows.map(({ msg, ms, app }) => [msg, ms, app])).toEqual([
      ["order 2999", "199", "shop"],
      ["order 2998", "198", "shop"],
    ]);
    expect(rows[0]?.time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/);
    // An answer of several streams that is full is asked for again on a server before 3.7.
    expect(server.requests.map(({ params }) => params.limit)).toEqual(version === "3.0.0" ? ["3", "6"] : ["3"]);

    const [clash = {}] = await rowsOf(await execute(`# ${range} limit=2\n{app="clash"} | json`));
    expect(clash).toMatchObject({ "line (2)": "meta line", "time (2)": "meta time", env_extracted: "parsed" });
    expect(await rowsOf(await execute(`# ${range} limit=19\n{app="twins"}`))).toHaveLength(version === "3.0.0" ? 1 : 3);
    const odd = await rowsOf(await execute(`# ${range} limit=19\n{app="odd"} != "xxxxxxxxxx"`));
    const lines = odd.map(({ line }) => line);
    expect(lines).toContain("\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m");
    expect(lines).toContain("nul \u0000 and bell \u0007");
    expect(lines).toHaveLength(11);
    expect(await rowsOf(await execute(`# ${range} limit=2\n{app="none"}`))).toEqual([]);
  });

  test.each(VERSIONS)("runs metric queries on a server of %s", async (version) => {
    const { execute, server } = await session(version);
    const levels = await rowsOf(await execute(`sum by (level) (count_over_time(${SHOP} | json [5m]))`));
    expect(levels.reduce((sum, { value }) => sum + (value as number), 0)).toBeGreaterThan(290);
    expect(await rowsOf(await execute("vector(1) / 0"))).toMatchObject([{ value: "NaN" }]);
    expect(await rowsOf(await execute("1 + 1"))).toEqual([{ value: 2 }]);
    const { results } = await execute(
      `# ${rangeOf(version)} step=10m\nsum by (app) (count_over_time({env="prod"}[5m]))`,
    );
    // Which other series has a value depends on where the instants of the captured run fell.
    const columns = results[0]?.columns.map(({ name }) => name);
    expect(columns?.[0]).toBe("time");
    expect(columns).toEqual(expect.arrayContaining(['{app="billing"}', '{app="shop"}']));
    expect(server.requests.at(-1)?.params.step).toBe("600");
  });

  test("a page and the next one, and a page nobody read up to", async () => {
    const { execute, server } = await session();
    const all = Array.from({ length: 1_200 }, (_, at) => `line ${at}`);
    let end: bigint | undefined;
    server.answers.set("queryRange", ({ params }) => {
      end ??= BigInt(params.end as string);
      const from = Number(end - BigInt(params.end as string));
      const values = all
        .slice(from, from + Number(params.limit))
        .map((line, at) => [String((end as bigint) - BigInt(1) - BigInt(from + at)), line]);
      return ok({ resultType: "streams", result: [{ stream: { app: "shop" }, values }] });
    });
    const lines = [];
    for (const offset of [0, 500, 1_000]) {
      const rows = await rowsOf(await execute(`# since=6h\n${SHOP}`, { page: { limit: 501, offset } }));
      lines.push(...rows.slice(0, 500).map(({ line }) => line));
    }
    expect(lines).toEqual(all);
    const gone = execute(`# since=6h\n{app="b"}`, { page: { limit: 501, offset: 500 } });
    expect((await refusalOf(gone)).kind).toBe("offset-unsupported");
  });

  test("a text of the editor stays the value of query, whatever signs it has", async () => {
    const { execute, server } = await session();
    const none = ok({ resultType: "streams", result: [] });
    server.answers.set("queryRange", none);
    const text = `# since=1h\n${SHOP} |= "&limit=5?a=b#c%26 100% a+b" |= \`\r\n\``;
    await execute(text);
    const [request] = server.requests;
    expect(request?.params).toMatchObject({ query: text, limit: "101", direction: "backward" });
    expect(Object.keys(request?.params ?? {}).toSorted()).toEqual(["direction", "end", "limit", "query", "start"]);
  });

  test("nothing but the first line's own names and values is sent", async () => {
    const { execute, server } = await session();
    for (const line of ["since=1h&x=1", "limit=1e9", "direction=up", "tenant=bank", "since=1h since=2h", "step=0s"]) {
      expect(await refusalOf(execute(`# ${line}\n${SHOP}`))).toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("Nothing was sent."),
      });
    }
    expect(server.requests).toEqual([]);
  });

  test("a later page that fails is told as a call's failure is", async () => {
    const { execute, server } = await session();
    server.answers.set("queryRange", ({ params }) => {
      const at = BigInt(params.end as string) - BigInt(1);
      const values = Array.from({ length: 101 }, (_, back) => [String(at - BigInt(back)), "x"]);
      return ok({ resultType: "streams", result: [{ stream: { app: "a" }, values }] });
    });
    const { results } = await execute(`# since=1h\n${SHOP}`);
    const pull = () => results[0]!.next({ maxRows: 100, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(100);
    server.answers.set("queryRange", errorAnswer(400, "parse error at line 1"));
    expect((await refusalOf(pull())).kind).toBe("query");
    await results[0]!.close();
  });
});

describe("a cancel", () => {
  test("ends its own run and no other, and asks the server for nothing", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle, server } = await session(NEWEST, { queryRange: handler });
    const run = refusalOf(execute(SHOP, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(SHOP, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(server.asked()).toEqual(["queryRange"]);
  });

  test.each([
    ["the call's end alone", ["abort"]],
    ["the call's end, then a cancel", ["abort", "cancel"]],
    ["a cancel, then the call's end", ["cancel", "abort"]],
  ])("%s ends a metric query once", async (_what, steps) => {
    const { handler, reached } = stalling();
    const { record, handle } = await session(NEWEST, { query: handler });
    const stop = new AbortController();
    const request = { statement: "vector(1)", page: { unlimited: true }, runId: "run-1" } as const;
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
    const late = await session(NEWEST, { queryRange: handler }, { statementTimeoutMs: 1_000 });
    expect((await refusalOf(late.execute(SHOP))).kind).toBe("timeout");

    const { record, handle } = await session(NEWEST, { queryRange: handler });
    const started = performance.now();
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const ended = refusalOf(record.console.execute(handle, request, callContext({ deadlineMs: 200 })));
    expect((await ended).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { queryRange: held.handler });
    const run = refusalOf(closed.execute(SHOP));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test.each([
    ["a page", { limit: 501, offset: 0 }],
    ["a whole read", { unlimited: true }],
  ] as const)(
    "names the time the call had, and not what was left of it for the last request of %s",
    async (_what, page) => {
      const { record, handle } = await session(NEWEST, {
        queryRange: ({ params }, response) => {
          const values = Array.from({ length: 101 }, (_, at) => [
            String(BigInt(params.end!) - BigInt(at + 1)),
            `l ${at}`,
          ]);
          const body = {
            status: "success",
            data: { resultType: "streams", result: [{ stream: { app: "shop" }, values }] },
          };
          // The first is answered late, and the one behind it never.
          if (params.limit === "101") setTimeout(() => response.end(JSON.stringify(body)), 700);
          return undefined;
        },
      });
      const request = { statement: SHOP, page };
      const answer = await record.console.execute(handle, request, callContext({ deadlineMs: 1_600 }));
      expect((await refusalOf(rowsOf(answer))).message).toBe("The server did not answer within 2 seconds.");
    },
  );

  test("opens no socket for the requests that were waiting for one", async () => {
    const server = await serving(NEWEST, { queryRange: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The two of the open, and the four that may be out at once.
    while (server.requests.length < 6) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

const REFUSALS = VERSIONS.flatMap((version) =>
  Object.entries(CAPTURES[version].refusals).map(([what, captured]) => [version, what, captured] as const),
);

test.each(REFUSALS)("%s refuses %s in one short sentence", (_version, _what, { route, status, type, body }) => {
  const error = refusalOfAnswer({ status, contentType: type, text: body }, { route, basePath: "", secretForms: [] });
  // The older version answers one of its limits as a failure of its own.
  expect(error.kind).toBe(status === 401 ? "authentication" : status === 500 ? "database" : "query");
  expect(error.message.length).toBeLessThan(700);
  expect(error.message).toBe(error.message.trim());
});

test.each([
  ["a user", {}, [PASSWORD, BASIC]],
  ["a token", { user: "", password: TOKEN }, [TOKEN]],
])(
  "the sign-in of %s is in nothing that is answered or refused, when a server repeats it",
  async (_who, connection, secrets) => {
    const forms = [...secrets, ...secrets.map(encodeURIComponent)];
    const said = `sent ${forms.join(" and ")}`;
    const list = [{ [said]: said, app: said, values: [["1", said]], stream: { app: said }, metric: { app: said } }];
    const holding = { status: "success", data: list, fields: list, detectedLabels: list, limits: list, version: said };
    const repeating: Handler[] = [
      ...[400, 401, 403, 404, 429, 500, 504].map((status) => errorAnswer(status, said)),
      { body: holding },
      { body: { ...holding, data: { resultType: "streams", result: list } } },
      { body: { status: "success", data: [], warnings: [said] } },
      { body: said },
    ];
    for (const answer of repeating) {
      const server = await fakeServer(capturedAnswers(NEWEST));
      cleanups.push(() => server.close());
      const record = served();
      const { handle } = await record.open(openContext(server.port, { connection }));
      for (const route of server.answers.keys()) server.answers.set(route, answer);
      const path = ["app", "shop"];
      const calls: (() => Promise<unknown> | undefined)[] = [
        ...["containers", "count", "list", "describe", "describeMany"].map(
          (action) => () =>
            record.objects?.tree?.(handle, { action, kind: "value", container: ["app"], path } as never, callContext()),
        ),
        () => record.objects?.source?.(handle, { path, kind: "value" }, callContext()),
        () => record.console.execute(handle, { statement: SHOP, page: { unlimited: true } }, callContext()),
        () => record.console.execute(handle, { statement: "vector(1)", page: { unlimited: true } }, callContext()),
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
