/** The record as Studio's host calls it, served through the SDK, on a fake Athena over a real socket. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteAnswer } from "@libredb/provider-sdk/calls";
import { OPERATIONS } from "../../src/operations";
import { athenaProviderImpl } from "../../src/provider";
import {
  type AthenaOptions,
  type FakeAthena,
  fakeAthena,
  firstAnswers,
  type Script,
  workgroupWith,
} from "../helpers/fake-athena";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { callContext, openContext, type Opening, refusalOf, rowsOf, served } from "../helpers/served";
import { NUMBERS, numbers } from "../helpers/statements";

const PAGE = { limit: 501, offset: 0 } as const;
const CATALOGS: AthenaOptions["catalogs"] = {
  AwsDataCatalog: {
    Type: "GLUE",
    databases: {
      shop: [
        { Name: "people", TableType: "EXTERNAL_TABLE", Columns: [{ Name: "id", Type: "bigint" }] },
        { Name: "adults", TableType: "VIRTUAL_VIEW", Columns: [{ Name: "id", Type: "bigint" }] },
      ],
      empty: [],
    },
  },
  lambda: { Type: "LAMBDA", databases: { d: [] } },
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function server(options: AthenaOptions = {}): Promise<FakeAthena> {
  const made = await fakeAthena({ catalogs: CATALOGS, ...options });
  cleanups.push(() => made.close());
  return made;
}

async function connected(options: AthenaOptions = {}, opening: Opening = {}) {
  const at = await server(options);
  const impl = served();
  const answer = await impl.open(openContext(at.port, opening));
  cleanups.push(() => impl.close(answer.handle, callContext()));
  const { handle } = answer;
  const run = (statement: string, runId?: string): Promise<ExecuteAnswer> =>
    impl.console.execute(handle, { statement, page: PAGE, ...(runId === undefined ? {} : { runId }) }, callContext());
  return { at, impl, answer, handle, run };
}
const scripted = (script: Script) => ({ script: () => script });

describe("the open", () => {
  test("reads the workgroup once and says which engine it runs on", async () => {
    const { at, answer } = await connected();
    expect(at.asked()).toEqual(["GetWorkGroup"]);
    expect(answer.serverVersion).toBe("Athena engine version 3");
    expect(answer.cautions ?? []).toEqual([]);
  });

  test.each<[string, AthenaOptions["workgroup"] & object, string]>([
    ["is disabled", workgroupWith({}, { State: "DISABLED" }), "is disabled"],
    [
      "runs another engine",
      workgroupWith({ EngineVersion: { EffectiveEngineVersion: "DuckDB engine version 1" } }),
      "runs on DuckDB engine version 1, which this provider does not support",
    ],
  ])("refuses a workgroup that %s", async (_what, workgroup, said) => {
    const at = await server({ workgroup });
    const refused = await refusalOf(served().open(openContext(at.port)));
    expect(refused.kind).toBe("config");
    expect(refused.message).toContain(said);
  });

  test("holds for a key that may not read the workgroup, and refuses one AWS does not know", async () => {
    const at = await server();
    const impl = served();
    at.answers.GetWorkGroup = errorAnswer("AccessDeniedException", "no");
    const { handle, serverVersion } = await impl.open(openContext(at.port));
    expect(serverVersion).toBeUndefined();
    expect(await impl.testConnection?.check?.(handle, callContext())).toMatchObject({
      cautions: [{ id: "workgroup-unread" }],
    });
    await impl.close(handle, callContext());
    at.answers.GetWorkGroup = errorAnswer("UnrecognizedClientException", "no");
    expect((await refusalOf(impl.open(openContext(at.port)))).kind).toBe("authentication");
  });

  test("a wrong secret is refused by the signature", async () => {
    const at = await server();
    const connection = { password: "another-secret-access-key" };
    expect((await refusalOf(served().open(openContext(at.port, { connection })))).kind).toBe("authentication");
  });
});

test("a statement is run, read and named in the answer", async () => {
  const { at, run } = await connected(scripted({ columns: NUMBERS, rows: numbers(3), scanned: 10_485_760 }));
  const answer = await run("SELECT n FROM t;");
  expect(answer).toMatchObject({
    pageApplied: true,
    warnings: [{ message: "Scanned 10 MB in Amazon S3.", severity: "info" }],
  });
  expect(await rowsOf(answer)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
  expect(at.count("StartQueryExecution")).toBe(1);
});

test("a failure of a statement carries its place, and one of a later page its kind", async () => {
  const failing = await connected(
    scripted({ end: "FAILED", error: { ErrorType: 1006, ErrorMessage: "line 1:8: no such column" } }),
  );
  const error = await failing.run("SELECT x").then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  expect(error?.message).toBe("line 1:8: no such column");
  const { at, impl, handle } = await connected(scripted({ columns: NUMBERS, rows: numbers(1_500) }));
  const answer = await impl.console.execute(
    handle,
    { statement: "SELECT 1", page: { unlimited: true } },
    callContext(),
  );
  at.answers.GetQueryResults = errorAnswer("AccessDeniedException", "no");
  const next = () => answer.results[0]?.next({ maxRows: 10_000, maxBytes: 1_000_000, measure: () => 1 });
  expect((await next())?.rows).toHaveLength(999);
  expect((await refusalOf(next())).kind).toBe("permission");
});

test("a cancel through the record stops the statement", async () => {
  const { at, impl, handle, run } = await connected(scripted({ polls: 999 }));
  const running = refusalOf(run("SELECT 1", "a"));
  while (at.count("GetQueryExecution") === 0) await Bun.sleep(5);
  expect(await impl.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: true });
  expect((await running).kind).toBe("cancelled");
});

test("a policy that refuses writes refuses one before it is sent", async () => {
  const { at, run } = await connected(scripted({ columns: NUMBERS, rows: [] }), { policy: { refuseWrites: true } });
  expect(await refusalOf(run("DROP TABLE t"))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  expect(at.count("StartQueryExecution")).toBe(0);
  await run("SELECT 1");
  expect(at.count("StartQueryExecution")).toBe(1);
});

test("the read-only policy refuses one as well, whatever the call says of itself", async () => {
  const at = await server();
  const impl = athenaProviderImpl();
  const { handle } = await impl.open(openContext(at.port, { policy: { readOnly: true } }));
  await expect(
    impl.console.execute(handle, { statement: "DROP TABLE t", page: PAGE }, callContext()),
  ).rejects.toMatchObject({ message: expect.stringMatching(/Nothing was sent\.$/) });
  expect(at.count("StartQueryExecution")).toBe(0);
  await impl.close(handle, callContext());
});

describe("a close", () => {
  test("stops the statement that runs, and sends nothing for a session without one", async () => {
    const at = await server(scripted({ polls: 999 }));
    const impl = served();
    const { handle } = await impl.open(openContext(at.port));
    const running = refusalOf(impl.console.execute(handle, { statement: "SELECT 1", page: PAGE }, callContext()));
    while (at.count("GetQueryExecution") === 0) await Bun.sleep(5);
    await impl.close(handle, callContext());
    expect((await running).kind).toBe("cancelled");
    expect(at.count("StopQueryExecution")).toBe(1);
    const { handle: idle } = await impl.open(openContext(at.port));
    const before = at.requests.length;
    await impl.close(idle, callContext());
    expect(at.requests).toHaveLength(before);
  });

  test("answers within ten seconds where Athena confirms nothing", async () => {
    const at = await server(scripted({ polls: 999, deaf: true }));
    const impl = served();
    const { handle } = await impl.open(openContext(at.port));
    const running = refusalOf(impl.console.execute(handle, { statement: "SELECT 1", page: PAGE }, callContext()));
    while (at.count("GetQueryExecution") === 0) await Bun.sleep(5);
    const started = performance.now();
    await impl.close(handle, callContext());
    expect(performance.now() - started).toBeLessThan(10_000);
    expect((await running).message).toContain("has not confirmed that the statement stopped");
    for (const execution of at.executions.values()) execution.state = "CANCELLED";
  }, 20_000);
});

test("everything but the user's own statement runs no query", async () => {
  const { at, impl, handle, run } = await connected(scripted({ columns: NUMBERS, rows: numbers(1) }));
  // The one of the user's, so that the panels have a statement to ask for.
  await rowsOf(await run("SELECT 1"));
  const ctx = () => callContext();
  const tree = (request: Parameters<NonNullable<NonNullable<typeof impl.objects>["tree"]>>[1]) =>
    impl.objects?.tree?.(handle, request, ctx());
  await impl.health(handle, ctx());
  await impl.testConnection?.check?.(handle, ctx());
  const SHOP = ["AwsDataCatalog", "shop"];
  expect(await tree({ action: "containers" })).toMatchObject({
    containers: [{ name: "AwsDataCatalog" }, { name: "lambda" }],
  });
  expect(await tree({ action: "containers", parent: ["AwsDataCatalog"] })).toMatchObject({
    containers: [{ name: "empty" }, { name: "shop" }],
  });
  expect(await tree({ action: "count", container: SHOP })).toEqual({
    counts: { table: { count: 1 }, view: { count: 1 } },
  });
  expect(await tree({ action: "list", container: SHOP, kind: "view" })).toMatchObject({
    objects: [{ name: "adults" }],
  });
  expect(await tree({ action: "describe", path: [...SHOP, "people"], kind: "table" })).toMatchObject({
    detail: { columns: [{ name: "id" }] },
  });
  expect(await tree({ action: "describeMany", container: SHOP, kind: "table" })).toMatchObject({
    details: [{ path: [...SHOP, "people"] }],
  });
  expect((await refusalOf(tree({ action: "containers", parent: ["lambda"] }))).kind).toBe("query");
  expect(await impl.objects?.source?.(handle, { path: [...SHOP, "people"], kind: "table" }, ctx())).toMatchObject({
    parts: [{ id: "description" }, { id: "statement" }],
  });
  const panels = [
    { panel: "overview" },
    { panel: "slowQueries", limit: 10 },
    { panel: "activeSessions", limit: 50 },
  ] as const;
  for (const request of panels) {
    // oxlint-disable-next-line no-await-in-loop -- one panel at a time, so a failure names it.
    expect(await impl.monitoring?.panel?.(handle, request, ctx())).toHaveProperty(request.panel);
  }
  expect(at.count("StartQueryExecution")).toBe(1);
  expect(at.executions.size).toBe(1);
  // Every operation the package knows was sent but the stop, so the count above is over all that could run one.
  expect([...new Set(at.asked())].sort()).toEqual(
    OPERATIONS.filter((operation) => operation !== "StopQueryExecution").sort(),
  );
  expect((await refusalOf(impl.monitoring?.panel?.(handle, { panel: "tables" }, ctx()))).message).toBeTruthy();
});
