/** The record as Studio's host calls it, served through the SDK, on a scripted server over a real socket. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteAnswer } from "@libredb/provider-sdk/calls";
import { OPERATIONS } from "../../src/operations";
import { databricksProviderImpl } from "../../src/provider";
import { PRINCIPAL_FIELDS, TOKEN } from "../helpers/credentials";
import {
  type DatabricksOptions,
  type FakeDatabricks,
  fakeDatabricks,
  refusal as refusedWith,
  type Script,
} from "../helpers/fake-databricks";
import { callContext, openContext, type Opening, refusalOf, rowsOf, served } from "../helpers/served";
import { NUMBERS, numbers } from "../helpers/statements";

const PAGE = { limit: 501, offset: 0 } as const;
const SALES = ["main", "sales"];
const CATALOGS: DatabricksOptions["catalogs"] = {
  main: {
    schemas: {
      sales: {
        tables: [
          { name: "orders", table_type: "MANAGED", columns: [{ name: "id", type_text: "bigint", position: 0 }] },
          { name: "recent", table_type: "VIEW", view_definition: "SELECT 1", columns: [] },
        ],
        volumes: [{ name: "raw", volume_type: "MANAGED" }],
        functions: [{ name: "twice", routine_body: "SQL", routine_definition: "a * 2" }],
      },
      empty: {},
    },
  },
  dev: { schemas: {} },
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function server(options: DatabricksOptions = {}): Promise<FakeDatabricks> {
  const made = await fakeDatabricks({ catalogs: CATALOGS, ...options });
  cleanups.push(() => made.close());
  return made;
}

async function connected(options: DatabricksOptions = {}, opening: Opening = {}) {
  const at = await server(options);
  const impl = served(at.port);
  const answer = await impl.open(openContext(opening));
  cleanups.push(() => impl.close(answer.handle, callContext()));
  const { handle } = answer;
  const run = (statement: string, runId?: string): Promise<ExecuteAnswer> =>
    impl.console.execute(handle, { statement, page: PAGE, ...(runId === undefined ? {} : { runId }) }, callContext());
  return { at, impl, answer, handle, run };
}
const scripted = (script: Script) => ({ script: () => script });
const PRINCIPAL = { connection: PRINCIPAL_FIELDS } as const;

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- asked again until it holds; the test's own time bounds it.
  while (!holds()) await Bun.sleep(5);
}

describe("the open", () => {
  test("reads the warehouse once and says which version it runs", async () => {
    const { at, answer } = await connected();
    expect(at.asked()).toEqual(["warehouse"]);
    expect(answer.serverVersion).toBe("Databricks SQL 2026.35 (CHANNEL_NAME_CURRENT)");
  });

  test("of a stopped warehouse leaves it stopped, and Test Connection says what starts it", async () => {
    const { at, impl, handle } = await connected({ warehouse: { state: "STOPPED" } });
    expect(await impl.testConnection?.check?.(handle, callContext())).toMatchObject({
      cautions: [{ id: "starts-warehouse", text: expect.stringContaining("billed") }],
    });
    expect(at.asked()).toEqual(["warehouse"]);
  });

  test("with a wrong token is refused, and no failure repeats it", async () => {
    const at = await server({
      interrupt: ({ token }) =>
        token === TOKEN ? undefined : refusedWith(401, "UNAUTHENTICATED", `the token ${token} is wrong`),
    });
    const password = "another-token-of-this-test";
    const refused = await refusalOf(served(at.port).open(openContext({ connection: { password } })));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).not.toContain(password);
  });

  test("of a host that is not Databricks' dials nothing", async () => {
    const at = await server();
    const impl = databricksProviderImpl();
    for (const host of ["127.0.0.1", "localhost", "example.org", "example.cloud.databricks.com.example.org"]) {
      const context = openContext({ connection: { host } });
      // oxlint-disable-next-line no-await-in-loop -- one host at a time, so a failure names it.
      expect((await refusalOf(impl.open(context))).message).toContain("Nothing was sent.");
      expect((context.socketEgress as unknown as { asked: string[] }).asked).toEqual([]);
    }
    expect(at.sockets.dialled).toBe(0);
  });

  test("without the egress service is refused", async () => {
    const at = await server();
    expect((await refusalOf(served(at.port).open(openContext({ egress: null })))).kind).toBe("config");
    expect(at.sockets.dialled).toBe(0);
  });
});

test("a statement is run, read and named in the answer, for both sign-ins", async () => {
  for (const opening of [{}, PRINCIPAL]) {
    // oxlint-disable-next-line no-await-in-loop -- one sign-in after the other.
    const { at, run } = await connected(scripted({ columns: NUMBERS, chunks: [numbers(2), numbers(1, 3)] }), opening);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    const answer = await run("SELECT n FROM t;");
    expect(answer.pageApplied).toBe(true);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    expect(await rowsOf(answer)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(at.count("start")).toBe(1);
  }
});

test("a failure of a statement and one of a later part carry their kind", async () => {
  const failing = await connected(
    scripted({ end: "FAILED", sqlState: "42P01", error: { error_code: "BAD_REQUEST", message: "no such table" } }),
  );
  expect((await refusalOf(failing.run("SELECT x"))).message).toContain("no such table");
  const { run } = await connected({
    ...scripted({ columns: NUMBERS, chunks: [numbers(1), numbers(1, 2)] }),
    interrupt: ({ operation }) =>
      operation === "chunk" ? refusedWith(403, "PERMISSION_DENIED", "may not") : undefined,
  });
  const answer = await run("SELECT 1");
  expect((await refusalOf(rowsOf(answer))).kind).toBe("permission");
});

test("a cancel through the record stops the statement", async () => {
  const { at, impl, handle, run } = await connected(scripted({ ms: 60_000 }));
  const running = refusalOf(run("SELECT 1", "a"));
  await until(() => at.count("status") > 0);
  expect(await impl.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: true });
  expect((await running).kind).toBe("cancelled");
  expect(at.states()).toEqual(["CANCELED"]);
});

test("a policy that refuses writes and the read-only one refuse one before it is sent", async () => {
  for (const policy of [{ refuseWrites: true }, { readOnly: true }]) {
    // The record without the SDK's own checks, so the package's refusal is the one that is seen.
    // oxlint-disable-next-line no-await-in-loop -- one policy after the other.
    const at = await server(scripted({ columns: NUMBERS, chunks: [[]] }));
    const impl = databricksProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port: at.port } });
    // oxlint-disable-next-line no-await-in-loop -- the same.
    const { handle } = await impl.open(openContext({ policy }));
    const run = (statement: string) => impl.console.execute(handle, { statement, page: PAGE }, callContext());
    // oxlint-disable-next-line no-await-in-loop -- the same.
    expect(await refusalOf(run("DROP TABLE t"))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(at.count("start")).toBe(0);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    await run("SELECT 1");
    expect(at.count("start")).toBe(1);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    await impl.close(handle, callContext());
  }
});

test("a read-only service principal starts with a token for reads alone", async () => {
  const { at, run } = await connected(scripted({ columns: NUMBERS, chunks: [numbers(1)] }), {
    ...PRINCIPAL,
    policy: { refuseWrites: true },
  });
  await rowsOf(await run("SELECT 1"));
  const [start] = at.requests.filter(({ operation }) => operation === "start");
  const minted = at.requests.filter(({ operation }) => operation === "token");
  expect(minted.map(({ body }) => new URLSearchParams(body).get("scope")).sort()).toEqual([
    "sql unity-catalog:read",
    "sql:restricted-query",
  ]);
  const others = at.requests.filter(({ operation }) => operation !== "start" && operation !== "token");
  expect(others.map(({ token }) => token)).not.toContain(start?.token);
});

describe("a close", () => {
  test("stops the statement that runs, and sends nothing for a session without one", async () => {
    const at = await server(scripted({ ms: 60_000 }));
    const impl = served(at.port);
    const { handle } = await impl.open(openContext());
    const running = refusalOf(impl.console.execute(handle, { statement: "SELECT 1", page: PAGE }, callContext()));
    await until(() => at.count("status") > 0);
    await impl.close(handle, callContext());
    expect((await running).kind).toBe("cancelled");
    expect(at.states()).toEqual(["CANCELED"]);
    const { handle: idle } = await impl.open(openContext());
    const before = at.requests.length;
    await impl.close(idle, callContext());
    expect(at.requests).toHaveLength(before);
    // Well under the five seconds after which the server lets go of an idle socket itself.
    await Bun.sleep(500);
    expect(at.sockets.open).toBe(0);
  });

  test("answers within its time where Databricks confirms nothing", async () => {
    const at = await server(scripted({ ms: 60_000, deaf: true }));
    const impl = served(at.port);
    const { handle } = await impl.open(openContext());
    const running = refusalOf(impl.console.execute(handle, { statement: "SELECT 1", page: PAGE }, callContext()));
    await until(() => at.count("status") > 0);
    const started = performance.now();
    await impl.close(handle, callContext());
    expect(performance.now() - started).toBeLessThan(20_000);
    expect((await running).message).toContain("not confirmed");
  }, 30_000);
});

test("a call that takes too much over all its answers is refused", async () => {
  let pages = 0;
  const { impl, handle } = await connected({
    interrupt: ({ operation }) => {
      if (operation !== "catalogs") return undefined;
      pages += 1;
      return { body: { catalogs: [], filler: "x".repeat(25 * 1_048_576), next_page_token: `part-${pages}` } };
    },
  });
  const refused = await refusalOf(impl.objects?.tree?.(handle, { action: "containers" }, callContext()));
  expect(refused.kind).toBe("byte-budget-refusal");
  expect(refused.message).toContain("together");
  expect(pages).toBe(3);
});

test("everything but the user's own statement starts none", async () => {
  const history = [
    { query_id: "q", status: "FINISHED", query_text: "SELECT 1", duration: 5 },
    { query_id: "r", status: "RUNNING", query_text: "SELECT 2", query_start_time_ms: Date.now() },
  ];
  const { at, impl, handle } = await connected({ warehouse: { state: "STOPPED" }, history });
  const ctx = () => callContext();
  const tree = (request: Parameters<NonNullable<NonNullable<typeof impl.objects>["tree"]>>[1]) =>
    impl.objects?.tree?.(handle, request, ctx());
  const source = (name: string, kind: string) =>
    impl.objects?.source?.(handle, { path: [...SALES, name], kind }, ctx());

  expect(await impl.health(handle, ctx())).toMatchObject({ description: "Stopped. The first statement starts it." });
  await impl.testConnection?.check?.(handle, ctx());
  expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "dev" }, { name: "main" }] });
  expect(await tree({ action: "containers", parent: ["main"] })).toMatchObject({
    containers: [{ name: "empty" }, { name: "sales" }],
  });
  expect(await tree({ action: "count", container: SALES })).toMatchObject({
    counts: { table: { count: 1 }, view: { count: 1 }, "metric-view": { count: 0 }, volume: { count: 1 } },
  });
  expect(await tree({ action: "list", container: SALES, kind: "function" })).toMatchObject({
    objects: [{ name: "twice" }],
  });
  expect(await tree({ action: "describe", path: [...SALES, "orders"], kind: "table" })).toMatchObject({
    detail: { columns: [{ name: "id", type: "bigint" }] },
  });
  expect(await tree({ action: "describeMany", container: SALES, kind: "table" })).toMatchObject({
    details: [{ path: [...SALES, "orders"], columns: [{ name: "id" }] }],
  });
  expect((await refusalOf(tree({ action: "list", container: ["main", "none"], kind: "table" }))).message).toContain(
    "does not exist",
  );
  expect(await source("orders", "table")).toMatchObject({ parts: [{ id: "description" }, { id: "definition" }] });
  expect(await source("recent", "view")).toMatchObject({ parts: [{ text: "SELECT 1" }, { id: "description" }] });
  expect(await source("raw", "volume")).toMatchObject({ parts: [{ id: "description" }, { id: "definition" }] });
  expect(await source("twice", "function")).toMatchObject({ parts: [{ text: "a * 2" }, { id: "description" }] });
  for (const request of [
    { panel: "overview" },
    { panel: "slowQueries", limit: 10 },
    { panel: "activeSessions", limit: 50 },
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one panel at a time, so a failure names it.
    expect(await impl.monitoring?.panel?.(handle, request, ctx())).toHaveProperty(request.panel);
  }
  expect((await refusalOf(impl.monitoring?.panel?.(handle, { panel: "tables" }, ctx()))).message).toBeTruthy();

  expect(at.count("start")).toBe(0);
  expect(at.statements.size).toBe(0);
  // Every operation the package knows was sent but the four of a statement, so the count is over all that could be one.
  const ofAStatement = ["start", "status", "chunk", "cancel"];
  expect([...new Set(at.asked())].sort()).toEqual(
    Object.keys(OPERATIONS)
      .filter((operation) => !ofAStatement.includes(operation))
      .sort(),
  );
});
