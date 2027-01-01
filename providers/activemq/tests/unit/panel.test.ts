/** The overview of each product: every figure by its name, and one that did not come left out. */
import { expect, test } from "bun:test";
import { inWords } from "../../src/panel";
import { beans, missing, ok } from "../helpers/fake-bridge";
import { session } from "../helpers/session";

test("Artemis, from one reading", async () => {
  const figures = {
    UptimeMillis: 90_061_000,
    TotalMessageCount: 7,
    QueueCount: 3,
    ConnectionCount: 2,
    AddressMemoryUsage: 52_428_800,
    GlobalMaxSize: 104_857_600,
    DiskStoreUsage: 0.417,
    MaxDiskUsage: 90,
    DivertNames: ["d"],
    BridgeNames: [],
  };
  const { server, overview } = await session("artemis", { replies: { broker: ok(figures) } });
  const read = await overview();
  expect(server.asked()).toEqual(["broker"]);
  expect(read).toMatchObject({ version: "2.58.0", uptime: "1d 1h 1m", activeConnections: 2, tableCount: 3 });
  expect(read.metrics).toEqual([
    { id: "messages", label: "Messages in the queues", value: 7 },
    { id: "connections", label: "Connections", value: 2 },
    { id: "memory", label: "Memory used", value: 50, unit: "percent", detail: "Of 100 MiB." },
    {
      id: "disk",
      label: "Disk",
      value: 41.7,
      unit: "percent",
      status: "ok",
      detail: "The broker makes senders wait at 90%.",
    },
    { id: "diverts", label: "Diverts", value: 1 },
    { id: "bridges", label: "Bridges", value: 0 },
  ]);
});

test.each([
  [0.8, 90, "ok"],
  [0.81, 90, "warning"],
  [0.9, 90, "critical"],
  [0.5, -1, undefined],
  ["much", 90, "no metric"],
])("a disk used by %p of at most %p is %p", async (DiskStoreUsage, MaxDiskUsage, status) => {
  const { overview } = await session("artemis", { replies: { broker: ok({ DiskStoreUsage, MaxDiskUsage }) } });
  const [disk] = (await overview()).metrics ?? [];
  expect(disk === undefined ? "no metric" : disk.status).toBe(status);
});

test("ActiveMQ Classic, from its figures and its queues in one request", async () => {
  const figures = {
    UptimeMillis: 61_000,
    CurrentConnectionsCount: 1,
    MemoryPercentUsage: 0,
    MemoryLimit: 1_048_576,
    StorePercentUsage: 3,
    TempPercentUsage: 0,
  };
  const { server, overview } = await session("activemq", {
    replies: { broker: ok(figures), queues: beans([{ Name: "a" }]) },
  });
  const read = await overview();
  expect(server.asked()).toEqual(["broker+queues"]);
  expect(read).toMatchObject({ version: "6.4.1", uptime: "1m", activeConnections: 1, tableCount: 1 });
  expect(read.metrics).toEqual([
    { id: "connections", label: "Connections", value: 1 },
    { id: "memory", label: "Memory used", value: 0, unit: "percent", detail: "Of 1 MiB." },
    { id: "store", label: "Store used", value: 3, unit: "percent" },
    { id: "temp", label: "Temporary store used", value: 0, unit: "percent" },
  ]);
});

test("a broker that tells nothing has an overview of its version alone", async () => {
  const { overview } = await session("activemq", { replies: { broker: ok({}), queues: missing } });
  expect(await overview()).toMatchObject({ version: "6.4.1", uptime: "N/A", tableCount: 0, metrics: [] });
});

test.each([
  [59, "0m"],
  [3_600, "1h 0m"],
  [86_400, "1d 0h 0m"],
])("%i seconds are %s", (seconds, words) => {
  expect(inWords(seconds)).toBe(words);
});
