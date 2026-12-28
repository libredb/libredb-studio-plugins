/**
 * The served record against a server that answers what a real one was captured to answer: every call Studio makes, for
 * each kind of key, and what may never leave the package: a key, a secret member, a write.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest, TreeAnswerOf } from "@libredb/provider-sdk/calls";
import { API_KEY } from "../helpers/api-key";
import { capturedAnswers, capturedBody, capturedRefusal, type KeyOwner, pagedList } from "../helpers/captures";
import { loopbackEgress, passThroughEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";
import { SECRET_MEMBER_NAMES } from "../helpers/secret-names";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(owner: KeyOwner, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(owner), ...changed });
  cleanups.push(() => server.close());
  return server;
}

async function session(owner: KeyOwner, changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving(owner, changed);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object) => record.objects?.tree?.(handle, request as never, callContext());
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { unlimited: true }, ...rest }, callContext());
  return { server, record, handle, tree, execute, close };
}

const DEVICE = "/applications/app1/devices/otaa-1";
const MAIN_HOST_TEST_PATH = "/ns/applications/connection-test/devices/connection-test";
const REQUESTS = [
  '{"read": "applications"}',
  '{"read": "devices", "application": "app1"}',
  '{"read": "device", "application": "app1", "device": "otaa-1"}',
  '{"read": "uplinks", "application": "app1", "device": "otaa-1"}',
  '{"read": "gateways"}',
  '{"read": "gateway", "gateway": "gw1"}',
];

describe("open", () => {
  test("asks who the key is, once, and nothing else", async () => {
    const { server } = await session("application");
    expect(server.requests.map(({ pathname }) => pathname)).toEqual(["/api/v3/auth_info"]);
  });

  test("a key the server does not know is an authentication failure, and the transport is closed", async () => {
    const server = await serving("application", {
      "/auth_info": errorAnswer(401, "pkg/identityserver:api_key_not_found"),
    });
    const refused = await refusalOf(served().open(openContext(server.port)));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).not.toContain(API_KEY);
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("a server that answers no owner is not taken for a session", async () => {
    const server = await serving("application", { "/auth_info": { body: {} } });
    expect((await refusalOf(served().open(openContext(server.port)))).kind).toBe("authentication");
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving("application");
    const openings: Opening[] = [
      { connection: { password: `Bearer ${API_KEY}` } },
      { connection: { host: "stack.example" } },
      { egress: null },
      { connection: { identityServerHost: "localhost" }, tunnelFarEnd: { host: "stack.example", port: 443 } },
    ];
    for (const opening of openings) {
      // oxlint-disable-next-line no-await-in-loop -- one open at a time, so a failure names its case.
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.requests).toEqual([]);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const server = await serving("application");
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("an open that is stopped ends at once", async () => {
    const stop = new AbortController();
    const stalled = await serving("application", {
      "/auth_info": () => {
        stop.abort();
        return undefined;
      },
    });
    const stopped = await refusalOf(served().open(openContext(stalled.port, { signal: stop.signal })));
    expect(stopped.kind).toBe("cancelled");
  });

  test("every host is asked of the egress service", async () => {
    const server = await serving("application");
    const egress = passThroughEgress();
    const record = served();
    const connection = { host: "localhost", identityServerHost: "127.0.0.1" };
    const { handle } = await record.open(openContext(server.port, { connection, egress }));
    await record.close(handle, callContext());
    expect(egress.asked).toEqual(["localhost", "127.0.0.1"]);
  });

  test("a server address the registry names is shown and never dialled", async () => {
    const foreign = "other-cluster.example";
    const body = {
      ...capturedBody(DEVICE),
      network_server_address: foreign,
      application_server_address: foreign,
    };
    const server = await serving("application", { [DEVICE]: { body } });
    const egress = passThroughEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { egress }));
    const request = '{"read": "device", "application": "app1", "device": "otaa-1"}';
    const answer = await record.console.execute(
      handle,
      { statement: request, page: { unlimited: true } },
      callContext({ egress }),
    );
    expect(await rowsOf(answer)).toMatchObject([{ network_server_address: foreign, network_state: "registered" }]);
    await record.close(handle, callContext());
    expect(new Set([...egress.asked, ...egress.resolved])).toEqual(new Set(["127.0.0.1"]));
  });
});

describe("the tree and the source", () => {
  test("are served for a key of an organization", async () => {
    const { tree, record, handle } = await session("organization");
    const { containers } = (await tree({ action: "containers" })) as TreeAnswerOf<"containers">;
    expect(containers.map(({ name }) => name)).toEqual(["app1", "Gateways"]);
    const counted: unknown = await tree({ action: "count", container: ["app1"] });
    expect(counted).toEqual({ counts: { device: { count: 6 } } });
    const { objects } = (await tree({
      action: "list",
      container: ["Gateways"],
      kind: "gateway",
    })) as TreeAnswerOf<"list">;
    expect(objects.map(({ name }) => name)).toEqual(["gw-gone", "gw-never", "gw1"]);
    const document = await record.objects?.source?.(
      handle,
      { path: ["app1", "otaa-1"], kind: "device" },
      callContext(),
    );
    expect(document?.parts.map(({ id }) => id)).toEqual(["registry", "network", "formatter"]);
  });

  test("describe a kind without columns, with no request", async () => {
    const { tree, server } = await session("application");
    const before = server.requests.length;
    const described: unknown = await tree({ action: "describe", path: ["app1", "otaa-1"], kind: "device" });
    expect(described).toEqual({
      detail: { path: ["app1", "otaa-1"], columns: [], indexes: [], foreignKeys: [] },
    });
    const many: unknown = await tree({ action: "describeMany", container: ["app1"], kind: "device" });
    expect(many).toEqual({ details: [] });
    expect(server.requests).toHaveLength(before);
  });
});

describe("the console", () => {
  test("reads, pages and says so", async () => {
    const { execute } = await session("application");
    const answer = await execute('{"read": "devices", "application": "app1"}', { page: { limit: 2, offset: 4 } });
    expect(answer.pageApplied).toBe(true);
    expect(answer.boundApplied).toBeUndefined();
    expect((await rowsOf(answer)).map((row) => row.device_id)).toEqual(["is-only", "otaa-1"]);
  });

  test("marks a read that stopped at its bound", async () => {
    const many = Array.from({ length: 10_001 }, (_value, at) => ({ ids: { gateway_id: `gw-${at}` } }));
    const { execute } = await session("organization", { "/gateways": pagedList("gateways", many) });
    const answer = await execute('{"read": "gateways"}');
    expect(answer.boundApplied).toBe(true);
    expect(answer.warnings).toEqual([{ message: "10,000 of 10,001 rows are shown, the most one read answers." }]);
  });

  test("refuses a text that is no request before anything is sent", async () => {
    const { execute, server } = await session("application");
    const before = server.requests.length;
    const refused = await refusalOf(execute("DELETE /applications/app1"));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(server.requests).toHaveLength(before);
  });

  test("a cancel ends its own run and no other", async () => {
    const waiting = Promise.withResolvers<void>();
    const stall: Handler = () => {
      waiting.resolve();
      return undefined;
    };
    const { execute, record, handle } = await session("gateway", { "/gateways/gw1": stall });
    const run = refusalOf(execute('{"read": "gateways"}', { runId: "run-1" }));
    await waiting.promise;
    expect(await record.console.cancel?.(handle, { runId: "run-2" }, callContext())).toEqual({ cancelled: false });
    expect(await record.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await record.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });
  });

  test("a run id that is in use is refused", async () => {
    const waiting = Promise.withResolvers<void>();
    const stall: Handler = () => {
      waiting.resolve();
      return undefined;
    };
    const { execute, record, handle } = await session("gateway", { "/gateways/gw1": stall });
    const run = refusalOf(execute('{"read": "gateways"}', { runId: "run-1" }));
    await waiting.promise;
    expect((await refusalOf(execute('{"read": "gateways"}', { runId: "run-1" }))).kind).toBe("refused-before-send");
    await record.console.cancel?.(handle, { runId: "run-1" }, callContext());
    await run;
  });

  test("a read ends at the statement timeout, and a closed session ends its reads", async () => {
    const stall: Handler = () => undefined;
    const late = await session("gateway", { "/gateways/gw1": stall }, { statementTimeoutMs: 100 });
    expect((await refusalOf(late.execute('{"read": "gateways"}'))).kind).toBe("timeout");
    const waiting = Promise.withResolvers<void>();
    const held = await session("gateway", {
      "/gateways/gw1": () => {
        waiting.resolve();
        return undefined;
      },
    });
    const run = refusalOf(held.execute('{"read": "gateways"}'));
    await waiting.promise;
    await held.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving("gateway", { "/gateways/gw1": () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: '{"read": "gateways"}', page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own request, and the four that may be out at once.
    while (server.requests.length < 5) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
    expect(server.requests).toHaveLength(5);
  });

  test("a read ends at its call's deadline", async () => {
    const { record, handle } = await session("gateway", { "/gateways/gw1": () => undefined });
    const started = performance.now();
    const read = record.console.execute(
      handle,
      { statement: '{"read": "gateways"}', page: { unlimited: true } },
      callContext({ deadlineMs: 200 }),
    );
    expect((await refusalOf(read)).message).toContain("did not answer within 1 second");
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("health, the overview and the check", () => {
  test("are served", async () => {
    const { record, handle } = await session("application");
    expect((await record.health(handle, callContext())).description).toBe("API key of an application");
    const panel = await record.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
    expect(panel).toMatchObject({ overview: { metrics: [{ id: "devices", value: 6 }] } });
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  });

  test("with a second host, Test Connection asks the main host too", async () => {
    const connection = { host: "localhost", identityServerHost: "127.0.0.1" };
    // Made from a captured device, since the server that was captured has none of this id.
    const named = (application: string, device: string) => ({
      ...capturedBody(`/ns${DEVICE}`),
      ids: { device_id: device, application_ids: { application_id: application } },
    });
    const answers: [string, Handler, string | undefined][] = [
      ["a narrow key's answer", capturedRefusal("the main host's test for a narrow key"), undefined],
      ["an administrator's answer", capturedRefusal("the main host's test for an administrator"), undefined],
      ["the device itself, where one has this id", { body: named("connection-test", "connection-test") }, undefined],
      ["an empty object", { body: {} }, "not as The Things Stack"],
      ["another server's object", { body: { status: "ok", ids: "none" } }, "not as The Things Stack"],
      ["another device", { body: named("connection-test", "otaa-1") }, "not as The Things Stack"],
      ["a device of another application", { body: named("app1", "connection-test") }, "not as The Things Stack"],
      ["a key it does not know", errorAnswer(401, "pkg/identityserver:api_key_not_found"), "Host does not know"],
      ["another server's page", { status: 200, body: "<html></html>" }, "not as The Things Stack"],
      ["another server's 404", { status: 404, body: "" }, "not as The Things Stack"],
      ["another server's 403", { status: 403, body: "Forbidden" }, "not as The Things Stack"],
      ["a server without this route", { status: 501, body: {} }, "HTTP 501"],
    ];
    for (const [what, answer, refused] of answers) {
      const changed = { [MAIN_HOST_TEST_PATH]: answer };
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names it.
      const { record, handle, server } = await session("gateway", changed, { connection });
      const check = Promise.resolve(record.testConnection?.check?.(handle, callContext()));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const said = refused === undefined ? await check : (await refusalOf(check)).message;
      if (refused === undefined) expect(said, what).toEqual({ cautions: [] });
      else expect(said, what).toContain(refused);
      expect(server.requests.at(-1)?.pathname, what).toEndWith(MAIN_HOST_TEST_PATH);
    }
    // One host has answered the open already.
    const { record, handle, server } = await session("gateway");
    await record.testConnection?.check?.(handle, callContext());
    expect(server.requests).toHaveLength(1);
  });

  test("another panel is not served", async () => {
    const { record, handle } = await session("application");
    const panel = record.monitoring?.panel?.(handle, { panel: "tables" } as never, callContext());
    expect((await refusalOf(panel)).message).toContain("does not offer");
  });
});

/** Every call of the record, one after another, and everything each answered or was refused with, as text. */
async function everything(
  owner: KeyOwner,
  changed: Record<string, Handler>,
): Promise<{ text: string; server: FakeServer }> {
  const { record, handle, tree, execute, server } = await session(owner, changed);
  const calls: (() => Promise<unknown> | undefined)[] = [
    () => tree({ action: "containers" }),
    () => tree({ action: "count", container: ["app1"] }),
    () => tree({ action: "count", container: ["Gateways"] }),
    () => tree({ action: "list", container: ["app1"], kind: "device" }),
    () => tree({ action: "list", container: ["Gateways"], kind: "gateway" }),
    () => record.objects?.source?.(handle, { path: ["app1", "otaa-1"], kind: "device" }, callContext()),
    () => record.objects?.source?.(handle, { path: ["Gateways", "gw1"], kind: "gateway" }, callContext()),
    ...REQUESTS.map((request) => async () => {
      const answer = await execute(request);
      return [answer.warnings, await rowsOf(answer)];
    }),
    () => record.health(handle, callContext()),
    () => record.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    () => record.testConnection?.check?.(handle, callContext()),
  ];
  const texts: string[] = [];
  for (const call of calls) {
    // oxlint-disable-next-line no-await-in-loop -- one call at a time, as a user makes them.
    const seen = await Promise.resolve(call()).catch((error: unknown) => {
      const { message, stack, cause } = error as Error;
      return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
    });
    texts.push(JSON.stringify(seen));
  }
  return { text: texts.join("\n"), server };
}

const SENTINEL = "SENTINEL-KEY-MATERIAL";

/** `value` with every secret member set in each of its objects, so wherever the server could put one, one is. */
function planted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(planted);
  if (typeof value !== "object" || value === null) return value;
  return {
    ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, planted(member)])),
    ...Object.fromEntries(SECRET_MEMBER_NAMES.map((name) => [name, { key: SENTINEL, value: SENTINEL }])),
  };
}

/** `value` with every position, address and attribute replaced by one a test can look for. */
const PRIVATE = { latitude: 12.345678, longitude: 98.765432, ip: "203.0.113.7", attributes: { site: "SITE-SENTINEL" } };
const PRIVATE_TEXTS = ["12.345678", "98.765432", "203.0.113.7", "SITE-SENTINEL"];

function marked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(marked);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => [
      name,
      Object.hasOwn(PRIVATE, name) ? PRIVATE[name as keyof typeof PRIVATE] : marked(member),
    ]),
  );
}

test("a position, an address and an attribute are in the rows and sources asked for, and nowhere else", async () => {
  const changed = Object.fromEntries(
    Object.entries(capturedAnswers("organization"))
      .filter(([path]) => path !== "/auth_info")
      .map(([path, handler]): [string, Handler] => [
        path,
        (request, response) => {
          const answer = typeof handler === "function" ? handler(request, response) : handler;
          return { ...answer, body: marked(answer?.body) };
        },
      ]),
  );
  // A refusal whose details carry them, as the server's error attributes could.
  changed["/applications/app1/devices/abp-2"] = errorAnswer(400, "pkg/x:refused", { ...PRIVATE });
  const { record, handle, tree, execute } = await session("organization", changed);
  const elsewhere = await Promise.all([
    tree({ action: "containers" }),
    tree({ action: "count", container: ["app1"] }),
    tree({ action: "list", container: ["app1"], kind: "device" }),
    tree({ action: "list", container: ["Gateways"], kind: "gateway" }),
    record.health(handle, callContext()),
    record.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    record.testConnection?.check?.(handle, callContext()),
    refusalOf(execute('{"read": "device", "application": "app1", "device": "abp-2"}')),
  ]);
  for (const text of PRIVATE_TEXTS) expect(JSON.stringify(elsewhere)).not.toContain(text);

  const asked = [
    await rowsOf(await execute('{"read": "gateway", "gateway": "gw1"}')),
    await record.objects?.source?.(handle, { path: ["app1", "otaa-1"], kind: "device" }, callContext()),
  ];
  for (const text of PRIVATE_TEXTS) expect(JSON.stringify(asked)).toContain(text);
});

describe("what never leaves the package", () => {
  test("a secret member, wherever the server puts one", async () => {
    const answers = capturedAnswers("organization");
    const changed = Object.fromEntries(
      Object.entries(answers)
        .filter(([path]) => path !== "/auth_info")
        .map(([path, handler]): [string, Handler] => [
          path,
          (request, response) => {
            const answer = typeof handler === "function" ? handler(request, response) : handler;
            return { ...answer, body: planted(answer?.body) };
          },
        ]),
    );
    const { text, server } = await everything("organization", changed);
    expect(text).toContain("Field sensors");
    expect(text).toContain("otaa-1");
    expect(text).not.toContain(SENTINEL);
    // The server did send them.
    expect(JSON.stringify(planted(capturedBody(DEVICE)))).toContain(SENTINEL);
    expect(server.requests.length).toBeGreaterThan(20);
  });

  test("the API key, when a server repeats it in every error", async () => {
    const [, , secret] = API_KEY.split(".") as [string, string, string];
    const repeating = (status: number): Handler => ({
      status,
      body: {
        message: `key ${API_KEY}`,
        details: [
          {
            namespace: `pkg/${API_KEY}`,
            name: secret,
            correlation_id: secret,
            attributes: { missing: [API_KEY, `RIGHT_${"B".repeat(52)}`] },
          },
        ],
      },
    });
    for (const status of [400, 401, 403, 404, 429, 500]) {
      const paths = Object.keys(capturedAnswers("organization")).filter((path) => path !== "/auth_info");
      const changed = Object.fromEntries(paths.map((path) => [path, repeating(status)]));
      // oxlint-disable-next-line no-await-in-loop -- one status at a time, so a failure names it.
      const { text } = await everything("organization", changed);
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(secret);
    }
  });

  test("a write: every request of every call is a GET of the API with no key in its address", async () => {
    for (const owner of ["application", "gateway", "organization", "user"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
      const { server } = await everything(owner, {});
      for (const { method, pathname, params } of server.requests) {
        expect(method).toBe("GET");
        expect(pathname).toStartWith("/api/v3/");
        expect(`${pathname}?${decodeURIComponent(String(params))}`).not.toContain("NNSXS");
      }
    }
  });
});
