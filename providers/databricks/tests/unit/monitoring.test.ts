/** Health and the panels: what is read of the warehouse and of Query History, and that no figure is made up. */
import { expect, test } from "bun:test";
import { readActiveSessions, readHealth, readOverview, readSlowQueries } from "../../src/monitoring";
import { WAREHOUSE_ID } from "../helpers/credentials";
import { WAREHOUSE } from "../helpers/fake-databricks";
import { refused, scripted } from "../helpers/scripted";

function on(replies: Parameters<typeof scripted>[0]) {
  const { send, requests } = scripted(replies);
  return { requests, scope: { send, warehouseId: WAREHOUSE_ID, secretForms: [] } };
}

test("health says what the warehouse does, and a stopped one is well", async () => {
  for (const [state, words] of [
    ["RUNNING", "The warehouse is running."],
    ["STOPPED", "Stopped. The first statement starts it."],
    ["STARTING", "The warehouse is starting."],
  ] as const) {
    const { scope, requests } = on({ warehouse: { ...WAREHOUSE, state } });
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
    expect(await readHealth(scope)).toMatchObject({ description: words, databaseSize: "N/A", cacheHitRatio: "N/A" });
    expect(requests.map(({ operation }) => operation)).toEqual(["warehouse"]);
  }
  expect((await readHealth(on({ warehouse: refused(403, "warehouse") }).scope)).description).toContain("may not read");
  await expect(readHealth(on({ warehouse: refused(401, "warehouse") }).scope)).rejects.toMatchObject({
    kind: "authentication",
  });
});

test("the overview states what Databricks does, and nothing else", async () => {
  const { metrics, version } = await readOverview(on({ warehouse: WAREHOUSE }).scope);
  expect(version).toBe("Databricks SQL 2026.35 (CHANNEL_NAME_CURRENT)");
  expect(metrics?.map(({ id, value }) => [id, value])).toEqual([
    ["warehouse", "example warehouse"],
    ["state", "RUNNING"],
    ["size", "2X-Small"],
    ["type", "PRO, serverless"],
    ["clusters", 1],
    ["auto-stop", "after 10 min"],
  ]);
  const bare = await readOverview(on({ warehouse: { id: "x", auto_stop_mins: 0 } }).scope);
  expect(bare.metrics?.map(({ id, value }) => [id, value])).toEqual([
    ["warehouse", WAREHOUSE_ID],
    ["auto-stop", "Never"],
  ]);
  const unread = await readOverview(on({ warehouse: refused(403, "warehouse") }).scope);
  expect(unread.metrics).toHaveLength(1);
  expect(unread.version).toBe("N/A");
});

test("the statements that have not ended are asked for by each state, the longest first", async () => {
  const now = Date.now();
  const RUNNING = {
    query_id: "a",
    status: "RUNNING",
    user_name: "u",
    query_text: "x".repeat(20_000),
    query_start_time_ms: now - 5_000,
  };
  const { scope, requests } = on({
    history: ({ query }) => {
      const status = query?.["filter_by.statuses"];
      if (status === "RUNNING") return { res: [RUNNING, { query_id: "b", status, query_start_time_ms: now - 90_000 }] };
      // Seen in both states, since it went on between the two lists.
      if (status === "QUEUED")
        return {
          res: [
            { ...RUNNING, status },
            { query_id: "c", status, query_start_time_ms: "?" },
          ],
        };
      return {};
    },
  });
  const sessions = await readActiveSessions(scope);
  expect(sessions.map(({ pid, state, activity, terminable }) => [pid, state, activity, terminable])).toEqual([
    ["b", "RUNNING", "active", false],
    ["a", "RUNNING", "active", false],
    ["c", "QUEUED", "waiting", false],
  ]);
  expect(sessions[1]?.query).toHaveLength(10_000);
  expect(sessions[2]).toMatchObject({ duration: "N/A", user: "N/A" });
  expect(requests.map(({ query }) => query?.["filter_by.statuses"]).sort()).toEqual([
    "COMPILED",
    "COMPILING",
    "QUEUED",
    "RUNNING",
    "STARTED",
  ]);
  expect(requests[0]?.query).toMatchObject({ "filter_by.warehouse_ids": WAREHOUSE_ID, max_results: "100" });
  expect(await readActiveSessions(scope, 1)).toHaveLength(1);
});

test("the slowest of the finished ones, and none without a duration", async () => {
  const res = [
    { query_id: "a", query_text: "SELECT 1", duration: 10, rows_produced: 1 },
    { query_id: "b", query_text: "SELECT 2", duration: 500 },
    { query_id: "c" },
  ];
  expect(await readSlowQueries(on({ history: { res } }).scope)).toEqual([
    { queryId: "b", query: "SELECT 2", calls: 1, totalTime: 500, avgTime: 500, rows: 0 },
    { queryId: "a", query: "SELECT 1", calls: 1, totalTime: 10, avgTime: 10, rows: 1 },
  ]);
  for (const body of [{ res: {} }, { res: [1] }]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
    await expect(readSlowQueries(on({ history: body }).scope)).rejects.toThrow("not Databricks' own");
  }
});
