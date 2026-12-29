/** Health and the panels: what each asks for, and that what Athena does not say is not made up. */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import {
  type MonitoringScope,
  readActiveSessions,
  readHealth,
  readOverview,
  readSlowQueries,
} from "../../src/monitoring";
import { WORKGROUP, workgroupWith } from "../helpers/fake-athena";
import { refused, scripted } from "../helpers/scripted";

const statement = (id: string, State: string, more: JsonObject = {}): JsonObject => ({
  QueryExecutionId: id,
  Query: `SELECT '${id}'`,
  QueryExecutionContext: { Database: "shop" },
  Status: { State, SubmissionDateTime: Date.now() / 1_000 - 90 },
  Statistics: { TotalExecutionTimeInMillis: 150 },
  ...more,
});

function on(executions: readonly JsonObject[], replies: Parameters<typeof scripted>[0] = {}) {
  const { send, requests } = scripted({
    GetWorkGroup: { WorkGroup: WORKGROUP },
    ListQueryExecutions: { QueryExecutionIds: executions.map(({ QueryExecutionId }) => QueryExecutionId) },
    BatchGetQueryExecution: { QueryExecutions: executions, UnprocessedQueryExecutionIds: [{ QueryExecutionId: "x" }] },
    ...replies,
  });
  const scope: MonitoringScope = {
    send,
    workgroup: { name: "primary", settings: undefined, stale: false },
    secretForms: [],
  };
  return { scope, requests };
}

describe("health", () => {
  test("reads the workgroup, which the session then goes by", async () => {
    const { scope, requests } = on([]);
    expect(await readHealth(scope)).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description: "The workgroup primary is enabled",
      roundTripMs: expect.any(Number) as unknown as number,
    });
    expect(requests).toEqual([{ operation: "GetWorkGroup", body: { WorkGroup: "primary" } }]);
    expect(scope.workgroup.settings?.scanLimit).toBe(1_000_000_000);
  });

  test("holds for a key that may not read it, and not for a workgroup that runs nothing", async () => {
    const denied = on([], { GetWorkGroup: refused("AccessDeniedException", "GetWorkGroup") });
    expect((await readHealth(denied.scope)).description).toBe("This key may not read the workgroup primary");
    const disabled = on([], { GetWorkGroup: { WorkGroup: workgroupWith({}, { State: "DISABLED" }) } });
    await expect(readHealth(disabled.scope)).rejects.toMatchObject({ kind: "config" });
  });
});

describe("the overview", () => {
  test("holds the engine, the limit and what runs now", async () => {
    const { scope } = on([statement("a", "RUNNING"), statement("b", "QUEUED"), statement("c", "SUCCEEDED")]);
    const detail = "among the last 50 statements";
    expect(await readOverview(scope)).toEqual({
      version: "Athena engine version 3",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 0,
      indexCount: 0,
      metrics: [
        { id: "workgroup", label: "Workgroup", value: "primary" },
        { id: "scan-limit", label: "Scan limit per statement", value: "953.67 MB" },
        { id: "running", label: "Running", value: 1, detail },
        { id: "queued", label: "Queued", value: 1, detail },
      ],
    });
  });

  test("leaves out what the key may not read, and says that no limit is set", async () => {
    const { scope } = on([], {
      GetWorkGroup: refused("AccessDeniedException", "GetWorkGroup"),
      ListQueryExecutions: refused("AccessDeniedException", "ListQueryExecutions"),
    });
    expect(await readOverview(scope)).toMatchObject({
      version: "N/A",
      metrics: [{ id: "workgroup" }],
    });
    const unlimited = on([], { GetWorkGroup: { WorkGroup: workgroupWith({ BytesScannedCutoffPerQuery: undefined }) } });
    expect((await readOverview(unlimited.scope)).metrics?.[1]).toMatchObject({ value: "None" });
    const broken = on([], { ListQueryExecutions: refused("InvalidRequestException", "ListQueryExecutions") });
    await expect(readOverview(broken.scope)).rejects.toMatchObject({ kind: "query" });
  });
});

describe("the statements", () => {
  test("that run or wait are the active sessions", async () => {
    const { scope, requests } = on([
      statement("a", "RUNNING"),
      statement("b", "QUEUED"),
      statement("c", "SUCCEEDED"),
      statement("d", "RUNNING", { Status: { State: "RUNNING" }, QueryExecutionContext: undefined, Query: undefined }),
    ]);
    const [a, b, d, ...rest] = await readActiveSessions(scope);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({
      pid: "a",
      user: "N/A",
      database: "shop",
      state: "RUNNING",
      activity: "active",
      query: "SELECT 'a'",
      duration: "1.50m",
    });
    expect(Math.abs((a?.durationMs ?? 0) - 90_000)).toBeLessThan(1_000);
    expect(a?.queryStart).toBeInstanceOf(Date);
    expect(b?.activity).toBe("waiting");
    expect(d).toEqual({
      pid: "d",
      user: "N/A",
      database: "",
      state: "RUNNING",
      activity: "active",
      query: "",
      duration: "N/A",
      durationMs: 0,
    });
    expect(requests).toEqual([
      { operation: "ListQueryExecutions", body: { WorkGroup: "primary", MaxResults: 50 } },
      { operation: "BatchGetQueryExecution", body: { QueryExecutionIds: ["a", "b", "c", "d"] } },
    ]);
    expect(await readActiveSessions(scope, 1)).toHaveLength(1);
  });

  test.each([
    [10, "s"],
    [-10, "0ms"],
    [7_200, "2.00h"],
    [Number.NEGATIVE_INFINITY, "N/A"],
  ])("sent %d s ago show how long they run", async (ago, duration) => {
    const SubmissionDateTime = Date.now() / 1_000 - ago;
    const { scope } = on([statement("a", "RUNNING", { Status: { State: "RUNNING", SubmissionDateTime } })]);
    expect((await readActiveSessions(scope))[0]?.duration).toEndWith(duration);
  });

  test("that ended are the slow queries, the slowest first", async () => {
    const took = (TotalExecutionTimeInMillis: unknown) => ({ Statistics: { TotalExecutionTimeInMillis } });
    const { scope } = on([
      statement("a", "SUCCEEDED"),
      statement("b", "FAILED", took(9_000)),
      statement("c", "CANCELLED", took(500)),
      statement("d", "RUNNING", took(99_999)),
      statement("e", "SUCCEEDED", took("many")),
      statement("f", "SUCCEEDED", { Statistics: undefined }),
    ]);
    const slow = await readSlowQueries(scope);
    expect(slow.map(({ queryId, totalTime }) => [queryId, totalTime])).toEqual([
      ["b", 9_000],
      ["c", 500],
      ["a", 150],
    ]);
    expect(slow[0]).toEqual({ queryId: "b", query: "SELECT 'b'", calls: 1, totalTime: 9_000, avgTime: 9_000, rows: 0 });
    expect(await readSlowQueries(scope, 2)).toHaveLength(2);
  });

  test("show no more than 65,536 characters of a text", async () => {
    const { scope } = on([
      statement("a", "RUNNING", { Query: "x".repeat(262_144) }),
      statement("b", "FAILED", { Query: "x".repeat(262_144) }),
    ]);
    expect((await readActiveSessions(scope))[0]?.query).toHaveLength(65_536);
    expect((await readSlowQueries(scope))[0]?.query).toHaveLength(65_536);
  });

  test("are asked for fifty at a time, the most a batch takes, whatever the list holds", async () => {
    const { scope, requests } = on(Array.from({ length: 60 }, (_, at) => statement(`s${at}`, "SUCCEEDED")));
    await readSlowQueries(scope);
    expect(requests.map(({ body }) => (body.QueryExecutionIds as unknown[] | undefined)?.length)).toEqual([
      undefined,
      50,
    ]);
  });

  test("of a workgroup that ran none are asked for once", async () => {
    const { scope, requests } = on([]);
    expect(await readSlowQueries(scope)).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  test("in an answer of another form are not Athena's", async () => {
    const answers: readonly Parameters<typeof scripted>[0][] = [
      { ListQueryExecutions: { QueryExecutionIds: [1] } },
      { ListQueryExecutions: { QueryExecutionIds: ["a"] }, BatchGetQueryExecution: { QueryExecutions: [1] } },
    ];
    for (const replies of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      await expect(readSlowQueries(on([], replies).scope)).rejects.toMatchObject({ kind: "connection" });
    }
  });
});
