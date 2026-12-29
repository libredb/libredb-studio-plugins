/** Health and the panels, over Spanner's statistics as its documentation shows them, and over a server without any. */
import { afterEach, expect, test } from "bun:test";
import type { ActiveSessionDetails } from "@libredb/provider-sdk/calls";
import { NO_STATISTICS } from "../../src/monitoring";
import { type Answer, stopServers, table } from "../helpers/fake-spanner";
import { callContext, opened, type Opened, refusalOf } from "../helpers/served";

afterEach(stopServers);

const panelOf = ({ impl, session }: Opened, panel: string, limit?: number) =>
  Promise.resolve(
    impl.monitoring?.panel?.(session, { panel, ...(limit === undefined ? {} : { limit }) } as never, callContext()),
  );

const ACTIVE = {
  id: "STRING",
  start: "TIMESTAMP",
  session: "STRING",
  text: "STRING",
  priority: "STRING",
  kind: "STRING",
};
const active = (rows: readonly (readonly unknown[])[]): Answer => table(ACTIVE, rows);

test("health answers without a number nobody knows", async () => {
  const it = await opened();
  const health = await it.impl.health(it.session, callContext());
  expect(health).toMatchObject({ description: "Spanner emulator", databaseSize: "N/A", slowQueries: [] });
  expect(it.fake.received.map(({ request }) => request.sql)).toEqual(["SELECT 1"]);
});

test.each(["spanner", "spannerpg"] as const)(
  "the overview of %s counts its tables and indexes at once",
  async (engine) => {
    const it = await opened({ answer: () => table({ t: "INT64", i: "INT64" }, [["5", "9"]]) }, { engine });
    expect(await panelOf(it, "overview")).toMatchObject({
      overview: {
        version: "Spanner emulator",
        tableCount: 5,
        indexCount: 9,
        metrics: [
          { id: "database", value: "shop" },
          { id: "dialect", value: engine === "spanner" ? "GoogleSQL" : "PostgreSQL" },
        ],
      },
    });
    expect(it.fake.received.map(({ request }) => request.sql)).toEqual([expect.stringMatching(/information_schema/i)]);
  },
);

test("the running queries, oldest first, each with how long it runs", async () => {
  const at = (ms: number) => new Date(Date.now() - ms).toISOString();
  const it = await opened({
    answer: () =>
      active([
        ["q1", at(7_300_000), "s1", "SELECT 1", "HIGH", "READ_ONLY"],
        ["", at(90_000), "s2", "x".repeat(20_000), null, null],
        ["q3", at(2_000), "s3", null, null, ""],
        ["q4", at(-60_000), "s4", "SELECT 4", null, "READ_WRITE"],
        ["q5", "no time", "s5", "SELECT 5", null, "NONE"],
      ]),
  });
  const { activeSessions = [] } = (await panelOf(it, "activeSessions")) as { activeSessions?: ActiveSessionDetails[] };
  expect(activeSessions.map(({ pid, state, duration }) => [pid, state, String(duration).slice(-1)])).toEqual([
    ["q1", "READ_ONLY", "h"],
    ["s2", "RUNNING", "m"],
    ["q3", "RUNNING", "s"],
    ["q4", "READ_WRITE", "s"],
    ["q5", "NONE", "A"],
  ]);
  expect(activeSessions[1]?.query).toHaveLength(10_000);
  expect(activeSessions[3]?.durationMs).toBe(0);
  expect(activeSessions[4]).not.toHaveProperty("queryStart");
  expect(activeSessions.every(({ terminable }) => terminable === false)).toBe(true);
  expect(((await panelOf(it, "activeSessions", 2)) as { activeSessions: unknown[] }).activeSessions).toHaveLength(2);
});

test("the slow queries of the last hour, their time in milliseconds", async () => {
  const columns = { text: "STRING", count: "INT64", seconds: "FLOAT64", rows: "FLOAT64" };
  const it = await opened({
    answer: () =>
      table(columns, [
        ["SELECT 1", "4", 1.5, 2],
        ["SELECT 2", null, "NaN", -1],
      ]),
  });
  expect(await panelOf(it, "slowQueries")).toEqual({
    slowQueries: [
      { query: "SELECT 1", calls: 4, totalTime: 6_000, avgTime: 1_500, rows: 2 },
      { query: "SELECT 2", calls: 0, totalTime: 0, avgTime: 0, rows: 0 },
    ],
  });
});

test.each([
  ["spanner", "Table not found: SPANNER_SYS.OLDEST_ACTIVE_QUERIES."],
  ["spannerpg", 'relation "spanner_sys.oldest_active_queries" does not exist'],
] as const)("%s: a server without statistics says so", async (engine, details) => {
  const it = await opened({ answer: () => [{ status: 3, details }] }, { engine });
  for (const panel of ["activeSessions", "slowQueries"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect(await refusalOf(panelOf(it, panel))).toMatchObject({ kind: "query", message: NO_STATISTICS });
  }
});

test("a refusal of the statistics is told as it is, and a panel nobody offers is refused", async () => {
  const it = await opened({ answer: () => [{ status: 7, details: "Denied" }] });
  expect(await refusalOf(panelOf(it, "slowQueries"))).toMatchObject({ kind: "permission", message: "Denied." });
  await expect(panelOf(it, "storage")).rejects.toThrow();
});
