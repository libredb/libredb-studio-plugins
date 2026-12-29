import { expect, test } from "bun:test";
import type { TableStats } from "@libredb/provider-sdk/calls";
import { MARKED, region, STATUS, type TakeOver } from "../helpers/hbase-server";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";

const panel = async ({ provider, handle }: TestSession, name: "overview" | "tables") =>
  provider.monitoring?.panel?.(handle, { panel: name }, callContext());
type Overview = { readonly overview: { readonly metrics: readonly { readonly id: string }[] } };
type Tables = { readonly tables: readonly TableStats[] };
const failing =
  (...paths: string[]): TakeOver =>
  ({ path }) =>
    paths.includes(path) ? { status: 500, body: MARKED } : undefined;

test("health is the cluster's version and the time of its answer", async () => {
  const { provider, handle } = await session();
  const health = await provider.health?.(handle, callContext());
  expect(health).toMatchObject({ description: "HBase 2.6.7", databaseSize: "N/A", activeSessions: [] });
  expect(health?.roundTripMs).toBeGreaterThanOrEqual(0);
});

test("the overview holds what the server states", async () => {
  const open = await session();
  expect(await panel(open, "overview")).toEqual({
    overview: {
      version: "2.6.7",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "9 MB",
      databaseSizeBytes: 9 * 1_048_576,
      tableCount: 2,
      indexCount: 0,
      metrics: [
        { id: "region-servers", label: "Region servers", value: 1 },
        { id: "dead-servers", label: "Dead region servers", value: 0 },
        { id: "regions", label: "Regions", value: 2 },
        { id: "requests", label: "Requests since the regions opened", value: 5 },
        { id: "average-load", label: "Regions per server", value: 2 },
        { id: "tables", label: "Tables", value: 2 },
      ],
    },
  });
});

test("a figure whose request fails is left out", async () => {
  const open = await session();
  open.server.take = failing("/status/cluster");
  expect(await panel(open, "overview")).toMatchObject({
    overview: { databaseSize: "N/A", metrics: [{ id: "tables", value: 2 }] },
  });
  open.server.take = failing("/namespaces");
  const answer = (await panel(open, "overview")) as Overview;
  expect(answer.overview.metrics.map(({ id }) => id)).not.toContain("tables");
});

test("the tables are named by their regions, the largest first", async () => {
  const open = await session();
  const mib = (value: number) => value * 1_048_576;
  const { tables } = (await panel(open, "tables")) as Tables;
  expect(tables).toEqual([
    { schemaName: "default", tableName: "orders", totalSize: "9 MB", totalSizeBytes: mib(9) },
    { schemaName: "hbase", tableName: "meta", totalSize: "2 MB", totalSizeBytes: mib(2) },
    { schemaName: "shop", tableName: "orders", totalSize: "1 MB", totalSizeBytes: mib(1) },
  ]);
  expect(open.asked()).toEqual(["GET /status/cluster"]);
  open.server.status = {
    ...STATUS,
    LiveNodes: [{ Region: Array.from({ length: 250 }, (_, at) => region(`t${at},,1.a.`, at, 0)) }],
  };
  const { tables: many } = (await panel(open, "tables")) as Tables;
  expect([many.length, many[0]?.tableName]).toEqual([200, "t249"]);
});

test("the tables panel says why it has no answer", async () => {
  const open = await session();
  open.server.take = failing("/status/cluster");
  const { message } = await refusalOf(panel(open, "tables"));
  expect(message).toBe("The server answered with status 500.");
});

test("test connection tells of dead region servers alone", async () => {
  const open = await session();
  const cautions = async () => {
    const answer = await open.provider.testConnection?.check?.(open.handle, callContext());
    return answer?.cautions.map(({ text }) => text);
  };
  expect(await cautions()).toEqual([]);
  open.server.status = { ...STATUS, DeadNodes: ["a,1,2"] };
  expect(await cautions()).toEqual([
    "One region server is dead: its regions are moved to others, and some may not answer meanwhile.",
  ]);
  open.server.status = { ...STATUS, DeadNodes: ["a,1,2", "b,1,2"] };
  expect(await cautions()).toEqual([
    "2 region servers are dead: their regions are moved to others, and some may not answer meanwhile.",
  ]);
  open.server.take = failing("/status/cluster");
  expect(await cautions()).toEqual([]);
  expect(open.server.writes()).toBe(0);
});
