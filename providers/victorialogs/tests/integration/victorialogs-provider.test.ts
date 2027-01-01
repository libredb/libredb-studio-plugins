/**
 * The served record against a server that answers what VictoriaLogs 1.40.0 and 1.57.0 were captured to answer: each
 * call Studio makes, and what may never leave the package: a password, and a word of a server that repeats what it was
 * sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { refusalOf as refusalOfAnswer } from "../../src/refusals";
import { isoNanos, nowNanos, readServerTime } from "../../src/times";
import { CAPTURES, capturedAnswers, VERSIONS, type Version } from "../helpers/captures";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import {
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  htmlAnswer,
  type Recorded,
  rows,
} from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const NEWEST = "1.57.0";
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

/** As many lines as were asked for, one in each nanosecond in front of the end. */
function newest({ params }: Recorded) {
  const end = readServerTime(params.end as string) as bigint;
  const limit = Number(/ limit (\d+)$/.exec(params.query as string)?.[1]);
  return rows(
    ...Array.from({ length: limit }, (_, at) => ({ _time: isoNanos(end - BigInt(at + 1)), _msg: `l ${at}` })),
  );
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
  test.each(VERSIONS)("asks a server of %s for its stream fields and its version, once", async (version) => {
    const server = await serving(version);
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    cleanups.push(() => record.close(handle, callContext()));
    expect(server.asked().toSorted()).toEqual(["buildInfo", "fields"]);
    expect(serverVersion).toBe(version);
    const { description, roundTripMs } = await record.health(handle, callContext());
    expect(description).toBe(`VictoriaLogs ${version}`);
    expect(roundTripMs).toBeGreaterThanOrEqual(0);
  });

  test("a gateway that keeps the version opens, and a wrong password does not", async () => {
    const narrow = await serving(NEWEST, { buildInfo: htmlAnswer(403) });
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(narrow.port));
    expect(serverVersion).toBeUndefined();
    expect((await record.health(handle, callContext())).description).toBe("VictoriaLogs");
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
      { connection: { tenant: "shop" } },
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
      fields: () => {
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
    expect(containers.map(({ name }) => name)).toEqual(["app", "env", "part"]);
    const values = { container: ["app"], kind: "value" };
    const { objects } = (await tree({ action: "list", ...values })) as { objects: object[] };
    expect(objects).toHaveLength(9);
    expect(objects).toContainEqual({ path: ["app", "shop"], name: "shop", kind: "value", rowCount: 3_000 });
    expect(await tree({ action: "count", container: ["app"] })).toEqual({ counts: { value: { count: 9 } } });
    const { detail } = (await tree({ action: "describe", path: ["app", "shop"], kind: "value" })) as {
      detail: { columns: { name: string; type: string }[] };
    };
    expect(detail.columns.slice(0, 2)).toMatchObject([
      { name: "time", type: "timestamp", nullable: false },
      { name: "line", type: "string", nullable: false },
    ]);
    const names = detail.columns.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["app", "env", "level", "ms", "path", "trace_id", "_stream"]));
    expect(await tree({ action: "describeMany", ...values })).toMatchObject({ details: { length: 9 } });
    const parts = (await source("app", "burst"))?.parts;
    expect(parts?.map((part) => [part.id, "text" in part])).toEqual([
      ["streams", true],
      ["fields", true],
    ]);
    const { overview } = (await panel("overview")) as { overview: { metrics: { value: number }[] } };
    expect(overview).toMatchObject({ version, tableCount: 0 });
    expect(overview.metrics.map(({ value }) => value)).toEqual([3, 4_837, 12]);
    expect(await check()).toEqual({ cautions: [] });
  });

  test("a tenant nobody has is one without a stream field", async () => {
    const { answers } = CAPTURES[NEWEST];
    const { check, tree } = await session(NEWEST, { fields: { body: answers["a tenant nobody has"]?.body } });
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await check()).toMatchObject({ cautions: [{ id: "nothing-there" }] });
  });

  test("a server that is older than the oldest version is refused at the open, in words", async () => {
    for (const buildInfo of [
      errorAnswer(400, 'unsupported path requested: "/select/buildinfo"'),
      { body: { status: "success", data: { version: "v1.39.0" } } },
    ]) {
      const server = await serving(NEWEST, { buildInfo });
      expect(await refusalOf(served().open(openContext(server.port)))).toMatchObject({
        kind: "connection",
        message: "This server is older than VictoriaLogs 1.40.0, the oldest version this provider reads.",
      });
    }
  });

  test("another panel is not served", async () => {
    const { panel } = await session();
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

describe("the console", () => {
  test.each(VERSIONS)("reads the lines of a server of %s", async (version) => {
    const { execute } = await session(version);
    const range = rangeOf(version);
    const answer = await execute(`# ${range} limit=2\n${SHOP}`);
    expect(answer.warnings).toEqual([
      {
        message:
          "The first 2 lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
      },
    ]);
    const lines = await rowsOf(answer);
    expect(lines.map(({ line, ms, app }) => [line, ms, app])).toEqual([
      ["order 2999", "199", "shop"],
      ["order 2998", "198", "shop"],
    ]);
    expect(Object.keys(lines[0] ?? {}).slice(0, 2)).toEqual(["time", "line"]);
    const [clash = {}] = await rowsOf(await execute(`# ${range} limit=2\n{app="clash"}`));
    expect(clash).toMatchObject({
      line: "inner",
      "line (2)": "another",
      "time (2)": "yesterday",
      id: "9007199254740993",
    });
    expect(await rowsOf(await execute(`# ${range} limit=19\n{app="twins"}`))).toHaveLength(3);
    const odd = await rowsOf(await execute(`# ${range} limit=19\n{app="odd"} -"xxxxxxxxxx"*`));
    const texts = odd.map(({ line }) => line);
    expect(texts).toContain("\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m");
    expect(texts).toContain("nul \u0000 and bell \u0007");
    expect(texts).toHaveLength(9);
    expect(await rowsOf(await execute(`# ${range} limit=2\n{app="none"}`))).toEqual([]);
  });

  test.each(VERSIONS)("reads rows and tables over time of a server of %s", async (version) => {
    const { execute, server } = await session(version);
    const counting = "stats by (level) count() lines";
    const levels = await rowsOf(await execute(`# ${rangeOf(version)}\n${SHOP} | ${counting}`));
    expect(levels.toSorted((a, b) => Number(a.lines) - Number(b.lines))).toEqual([
      { level: "error", lines: 60 },
      { level: "info", lines: 2_940 },
    ]);
    expect(await rowsOf(await execute("* | stats count() lines, avg(none) mean"))).toMatchObject([{ mean: "NaN" }]);
    const { results, warnings } = await execute(
      `# ${rangeOf(version)} step=10m\n{env="prod"} | stats by (app) count() lines`,
    );
    expect(warnings).toEqual([]);
    const columns = results[0]?.columns.map(({ name }) => name);
    expect(columns?.toSorted()).toEqual(['lines {app="billing"}', 'lines {app="burst"}', 'lines {app="shop"}', "time"]);
    expect(server.requests.at(-1)?.params.step).toBe("600000ms");
  });

  test("a page and the next one, and a page nobody read up to", async () => {
    const { execute, server } = await session();
    const all = Array.from({ length: 1_200 }, (_, at) => `line ${at}`);
    let end: bigint | undefined;
    server.answers.set("query", ({ params }) => {
      const before = readServerTime(params.end as string) as bigint;
      end ??= before;
      const from = Number(end - before);
      const limit = Number(/ limit (\d+)$/.exec(params.query as string)?.[1]);
      const line = (_msg: string, at: number) => ({ _time: isoNanos(before - BigInt(1 + at)), _msg, app: "shop" });
      return rows(...all.slice(from, from + limit).map(line));
    });
    const lines = [];
    for (const offset of [0, 500, 1_000]) {
      const page = await rowsOf(await execute(`# since=6h\n${SHOP}`, { page: { limit: 501, offset } }));
      lines.push(...page.slice(0, 500).map(({ line }) => line));
    }
    expect(lines).toEqual(all);
    const gone = execute(`# since=6h\n{app="b"}`, { page: { limit: 501, offset: 500 } });
    expect((await refusalOf(gone)).kind).toBe("offset-unsupported");
  });

  test("a text of the editor stays the beginning of query, whatever signs it has", async () => {
    const { execute, server } = await session();
    server.answers.set("query", rows());
    for (const end of ["", " #", " # x", " \r", ' "open']) {
      const text = `# since=1h\n${SHOP} -"&limit=5?a=b#c%26 100% a+b" -\`\r\n\`${end}`;
      server.requests.length = 0;
      await execute(text);
      const [request] = server.requests;
      expect(request?.params.query).toBe(`${text}\n| sort by (_time) desc limit 502`);
      const names = ["allow_partial_response", "end", "query", "start", "time", "timeout"];
      expect(Object.keys(request?.params ?? {}).toSorted()).toEqual(names);
    }
  });

  test("nothing but the first line's own names and values is sent", async () => {
    const { execute, server } = await session();
    for (const line of ["since=1h&x=1", "limit=1e9", "direction=up", "tenant=7", "since=1h since=2h", "step=0s"]) {
      expect(await refusalOf(execute(`# ${line}\n${SHOP}`))).toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("Nothing was sent."),
      });
    }
    expect(server.requests).toEqual([]);
  });

  test("a later page that fails is told as a call's failure is", async () => {
    const { execute, server } = await session();
    server.answers.set("query", (request) => newest(request));
    const { results } = await execute(`# since=1h\n${SHOP}`, { page: { unlimited: true } });
    const pull = () => results[0]!.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toHaveLength(5_000);
    server.answers.set("query", errorAnswer(400, "cannot parse this"));
    expect((await refusalOf(pull())).kind).toBe("query");
    await results[0]!.close();
  });
});

describe("a cancel", () => {
  test("ends its own run and no other, and asks the server for nothing", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle, server } = await session(NEWEST, { query: handler });
    const run = refusalOf(execute(SHOP, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(SHOP, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(server.asked()).toEqual(["query"]);
  });

  test.each([
    ["the call's end alone", ["abort"]],
    ["the call's end, then a cancel", ["abort", "cancel"]],
    ["a cancel, then the call's end", ["cancel", "abort"]],
  ])("%s ends a query of rows once", async (_what, steps) => {
    const { handler, reached } = stalling();
    const { record, handle } = await session(NEWEST, { query: handler });
    const stop = new AbortController();
    const request = { statement: "* | stats count()", page: { unlimited: true }, runId: "run-1" } as const;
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
    const late = await session(NEWEST, { query: handler }, { statementTimeoutMs: 1_000 });
    expect((await refusalOf(late.execute(SHOP))).kind).toBe("timeout");

    const { record, handle } = await session(NEWEST, { query: handler });
    const started = performance.now();
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const ended = refusalOf(record.console.execute(handle, request, callContext({ deadlineMs: 200 })));
    expect((await ended).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session(NEWEST, { query: held.handler });
    const run = refusalOf(closed.execute(SHOP));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("names the time the call had, and not what was left of it for the last request", async () => {
    const { record, handle } = await session(NEWEST, {
      query: (() => {
        let asked = 0;
        // The first is answered late, and the one behind it never.
        return (request, response) => {
          asked += 1;
          const { headers, body } = newest(request);
          if (asked === 1) setTimeout(() => response.writeHead(200, headers).end(body), 700);
          return undefined;
        };
      })(),
    });
    const request = { statement: SHOP, page: { unlimited: true } } as const;
    const answer = await record.console.execute(handle, request, callContext({ deadlineMs: 1_600 }));
    expect((await refusalOf(rowsOf(answer))).message).toBe("The server did not answer within 2 seconds.");
  });

  test("opens no socket for the requests that were waiting for one", async () => {
    const server = await serving(NEWEST, { query: () => undefined });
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
  const error = refusalOfAnswer(
    { status, contentType: type, text: body },
    { request: { route }, basePath: "", secretForms: [] },
  );
  expect(error.kind).toBe(status === 401 ? "authentication" : "query");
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
    const values = [{ value: said, hits: 1 }];
    const table = { resultType: "matrix", result: [{ metric: { [said]: said }, values: [[1, said]] }] };
    const line = (fields: object) => rows({ _time: isoNanos(nowNanos() - BigInt(1_000_000_000)), ...fields });
    const repeating: Handler[] = [
      ...[400, 401, 403, 404, 422, 429, 500, 502, 503, 504].map((status) => errorAnswer(status, said)),
      { status: 422, body: { status: "error", errorType: "422", error: said } },
      { body: { values } },
      { body: { status: "success", data: table } },
      { body: { status: "success", data: { version: said } } },
      line({ _msg: said }),
      line({ [said]: "a" }),
      line({ _stream: `{app=${JSON.stringify(said)}}` }),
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
        () =>
          record.console.execute(handle, { statement: "* | stats count()", page: { unlimited: true } }, callContext()),
        () =>
          record.console.execute(
            handle,
            { statement: "# since=1h step=1m\n* | stats count()", page: { unlimited: true } },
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
