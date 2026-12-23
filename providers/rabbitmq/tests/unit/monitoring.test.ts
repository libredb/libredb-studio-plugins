/**
 * The version rule by its three numbers, health as one GET, and the three panels: the overview's figures with no
 * cluster name, the connections and the fullest queues, each with and without the monitoring tag and the broker's
 * statistics, and each through the served record, as Studio asks for it. Maintenance is not offered (the manifest's
 * calls), so the legacy refusal has no package home.
 */
import { describe, expect, test } from "bun:test";
import type { MonitoringPanelRequest, ProviderImpl } from "@libredb/provider-sdk/calls";
import { ALARM_CAUTION, DatabaseConfigError } from "../../src/errors";
import { readConnectionOptions } from "../../src/connection-options";
import { createManagementClient } from "../../src/management/client";
import { readHealth, readOverview, readQueueStats, readSessions, supportedVersion } from "../../src/monitoring";
import { rabbitmqProviderImpl } from "../../src/provider";
import { rabbitmqConnection } from "../helpers/connection";
import { createManagementStub, jsonOk, manualDeadlines, sessionLimiters } from "../helpers/management-stub";
import { PASS_THROUGH_EGRESS } from "../helpers/egress";
import { callContext, openContext, served } from "../helpers/served";

const VERSION_KEY = "GET /api/overview?columns=rabbitmq_version,product_name";
const FULL_KEY =
  "GET /api/overview?columns=rabbitmq_version,product_name,management_version,disable_stats,queue_totals,object_totals,message_stats";
const ALARMS_KEY = "GET /api/health/checks/alarms";
const WHOAMI_KEY = "GET /api/whoami";
const NODES_KEY =
  "GET /api/nodes?columns=name,running,mem_used,mem_limit,mem_alarm,disk_free,disk_free_limit,disk_free_alarm,fd_used,fd_total,partitions";
const STATISTICS_KEY = "GET /api/overview?columns=disable_stats";
const STATISTICS_OFF =
  "The broker's statistics are off (management_agent.disable_metrics_collector or management.disable_stats)";
const UNREADABLE =
  "This server's management API reports a version Studio cannot read; Studio supports RabbitMQ 4.2 and later.";

function client() {
  const stub = createManagementStub();
  return {
    stub,
    client: createManagementClient({
      endpoint: readConnectionOptions(rabbitmqConnection()).management,
      transport: stub.factory,
      deadlineSignal: manualDeadlines().factory,
      queryTimeoutMs: 60_000,
      lifetime: new AbortController().signal,
      egress: PASS_THROUGH_EGRESS,
      limiters: sessionLimiters(),
    }),
  };
}

async function rejected(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("the read did not reject");
}

describe("supportedVersion", () => {
  test("compares the three numbers, never the text", () => {
    for (const accepted of ["4.2.0", "4.2.9", "4.3.6", "4.10.0", "4.3.0+3f2a1b", "4.2.0-rc.1", "5.0.0", "10.0.0"])
      expect(supportedVersion(accepted)).toBe(accepted);
    for (const refused of ["4.1.9", "3.13.7", "4.1.99", "0.0.0"]) {
      let thrown: unknown;
      try {
        supportedVersion(refused);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DatabaseConfigError);
      expect((thrown as Error).message).toBe(`This broker runs RabbitMQ ${refused}; Studio supports 4.2 and later.`);
    }
  });

  test("a value of another shape is refused without being shown", () => {
    for (const odd of [
      "4.2",
      "v4.3.6",
      "4.3.6 ",
      "12345.0.0",
      "4.3.6_x",
      "<script>",
      "x".repeat(61_440),
      `4.3.6+${"a".repeat(65)}`,
    ]) {
      let thrown: unknown;
      try {
        supportedVersion(odd);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as Error).message).toBe(UNREADABLE);
    }
    expect(supportedVersion(`4.3.6+${"a".repeat(63)}`)).toContain("4.3.6+");
  });
});

describe("readHealth", () => {
  test("one GET of the version; no connection count", async () => {
    const { stub, client: c } = client();
    stub.answer(VERSION_KEY, jsonOk({ rabbitmq_version: "4.3.6", product_name: "RabbitMQ" }));
    expect(await readHealth(c)).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
    });
    expect(stub.keys()).toEqual([VERSION_KEY]);
  });
});

/** What 4.4.1 answers with 400 messages waiting, one consumer that acknowledges nothing and a publisher at work. */
const BUSY = {
  rabbitmq_version: "4.4.1",
  product_name: "RabbitMQ",
  management_version: "4.4.1",
  disable_stats: false,
  message_stats: {
    publish: 420,
    publish_details: { rate: 12.4 },
    deliver_get: 20,
    deliver_get_details: { rate: 0 },
    ack: 0,
    ack_details: { rate: 0 },
  },
  queue_totals: { messages: 420, messages_ready: 400, messages_unacknowledged: 20 },
  object_totals: { channels: 1, consumers: 1, queues: 3, exchanges: 8, connections: 2 },
};
const GIB = 1024 ** 3;
const node = (name: string, figures: object) => ({
  name,
  running: true,
  mem_used: GIB,
  mem_limit: 10 * GIB,
  mem_alarm: false,
  disk_free: 500 * GIB,
  disk_free_limit: 50_000_000,
  disk_free_alarm: false,
  ...figures,
});

/** A broker's overview for a user with `tags`, and the metrics it answers by id. */
async function overviewOf(tags: readonly string[], full: object, nodes: readonly object[] = [], alarm = false) {
  const { stub, client: c } = client();
  stub.answer(WHOAMI_KEY, jsonOk({ name: "someone", tags }));
  stub.answer(FULL_KEY, jsonOk(full));
  stub.answer(ALARMS_KEY, alarm ? jsonOk({ status: "failed", alarms: [] }, 503) : jsonOk({ status: "ok" }));
  if (nodes.length > 0) stub.answer(NODES_KEY, jsonOk(nodes));
  const overview = await readOverview(c);
  const metrics = overview.metrics ?? [];
  return { stub, overview, metrics, metric: (id: string) => metrics.find((one) => one.id === id) };
}

describe("readOverview", () => {
  test("a management user sees the messages, the rates and the queues of its virtual hosts, and no node is asked", async () => {
    const { stub, overview, metrics } = await overviewOf(["management"], BUSY);
    const detail = "Of the virtual hosts this user has permissions on.";
    expect(metrics).toEqual([
      { id: "messages-ready", label: "Messages ready", value: 400, unit: "count", detail },
      { id: "messages-unacknowledged", label: "Messages unacknowledged", value: 20, unit: "count", detail },
      { id: "publish-rate", label: "Publish rate", value: 12.4, unit: "per-second", detail },
      { id: "deliver-rate", label: "Deliver rate", value: 0, unit: "per-second", detail },
      { id: "acknowledge-rate", label: "Acknowledge rate", value: 0, unit: "per-second", detail },
      { id: "queues", label: "Queues and streams", value: 3, unit: "count", detail },
      { id: "resource-alarm", label: "Resource alarm", value: "None", status: "ok" },
    ]);
    // The broker says 2 connections to this user too, or 0, of which neither is the broker's count.
    expect(overview).toMatchObject({
      version: "RabbitMQ 4.4.1",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "No resource alarm",
      tableCount: 3,
      indexCount: 0,
    });
    expect(overview).not.toHaveProperty("activeConnections");
    expect(overview).not.toHaveProperty("tableCountSampledFrom");
    expect(stub.keys().sort()).toEqual([ALARMS_KEY, FULL_KEY, WHOAMI_KEY].sort());
  });

  test("a monitoring user also sees the connections, and the nodes nearest to their memory and disk limits", async () => {
    const { overview, metrics } = await overviewOf(["monitoring"], BUSY, [
      node("rabbit@a", { mem_used: 2 * GIB, disk_free: 80_000_000 }),
      node("rabbit@b", { mem_used: 8.5 * GIB }),
    ]);
    expect(overview.activeConnections).toBe(2);
    expect(metrics.slice(0, 6).every((metric) => !("detail" in metric))).toBe(true);
    expect(metrics.slice(6)).toEqual([
      { id: "connections", label: "Connections", value: 2, unit: "count" },
      { id: "resource-alarm", label: "Resource alarm", value: "None", status: "ok" },
      { id: "nodes", label: "Nodes running", value: "2 of 2", status: "ok" },
      {
        id: "memory",
        label: "Memory used",
        value: 85,
        unit: "percent",
        status: "warning",
        detail: "rabbit@b, the node nearest to its limit: 8.5 GB of 10 GB.",
      },
      {
        id: "disk-free",
        label: "Disk free",
        value: 80_000_000,
        unit: "bytes",
        status: "warning",
        detail: "rabbit@a, the node nearest to its limit; its limit is 47.68 MB.",
      },
    ]);
  });

  test("a node inside its limits is ok, and one with an alarm critical, whatever its figures say", async () => {
    const calm = await overviewOf(["administrator"], BUSY, [node("rabbit@a", {})]);
    expect([calm.metric("memory")?.status, calm.metric("disk-free")?.status]).toEqual(["ok", "ok"]);
    const { overview, metric } = await overviewOf(
      ["administrator"],
      BUSY,
      [node("rabbit@a", { mem_alarm: true, disk_free: 0, disk_free_alarm: true })],
      true,
    );
    expect([metric("memory")?.status, metric("disk-free")?.status]).toEqual(["critical", "critical"]);
    expect(metric("disk-free")?.value).toBe(0);
    expect(metric("resource-alarm")).toEqual({
      id: "resource-alarm",
      label: "Resource alarm",
      value: "Active",
      status: "critical",
      detail: ALARM_CAUTION,
    });
    expect(overview.databaseSize).toBe(ALARM_CAUTION);
  });

  test("memory past its limit, or with a limit of 0, is 100 percent of it", async () => {
    for (const figures of [{ mem_used: 12 * GIB }, { mem_limit: 0 }]) {
      const { metric } = await overviewOf(["monitoring"], BUSY, [node("rabbit@a", figures)]);
      expect(metric("memory")).toMatchObject({ value: 100, status: "warning" });
    }
  });

  test("a node is near its memory limit from 80 percent of it, and near its disk limit below twice that", async () => {
    const near = async (figures: object) => {
      const { metric } = await overviewOf(["monitoring"], BUSY, [node("rabbit@a", figures)]);
      return [metric("memory")?.status, metric("disk-free")?.status];
    };
    expect(await near({ mem_used: 8 * GIB - 1, disk_free: 100_000_000 })).toEqual(["ok", "ok"]);
    expect(await near({ mem_used: 8 * GIB, disk_free: 99_999_999 })).toEqual(["warning", "warning"]);
  });

  test("the node shown is one in alarm, then the one nearest by the part of its limit its status is judged by", async () => {
    const full = node("rabbit@full", { mem_used: 10 * GIB, disk_free: 60_000_000 });
    const inAlarm = await overviewOf(["monitoring"], BUSY, [
      full,
      node("rabbit@alarm", { mem_used: 9.5 * GIB, mem_alarm: true, disk_free: 90_000_000, disk_free_alarm: true }),
    ]);
    expect(inAlarm.metric("memory")).toMatchObject({
      value: 95,
      status: "critical",
      detail: "rabbit@alarm, a node in alarm: 9.5 GB of 10 GB.",
    });
    expect(inAlarm.metric("disk-free")).toMatchObject({
      value: 90_000_000,
      status: "critical",
      detail: "rabbit@alarm, a node in alarm; its limit is 47.68 MB.",
    });
    // 400 MB over a limit of 50 MB is far from it, and 1.5 GB over a limit of 1 GB is not.
    const ratios = await overviewOf(["monitoring"], BUSY, [
      node("rabbit@a", { disk_free: 400_000_000, disk_free_limit: 50_000_000 }),
      node("rabbit@b", { disk_free: 1.5 * GIB, disk_free_limit: GIB }),
      node("rabbit@c", { disk_free: 1, disk_free_limit: 0 }),
    ]);
    expect(ratios.metric("disk-free")).toMatchObject({ value: 1.5 * GIB, status: "warning" });
    expect(ratios.metric("disk-free")?.detail).toStartWith("rabbit@b,");
  });

  test("a node that is down is said by name, since the totals no longer count what it holds", async () => {
    const down = (name: string) => ({ name, running: false });
    const one = await overviewOf(["monitoring"], BUSY, [node("rabbit@a", {}), down("rabbit@b")]);
    expect(one.metric("nodes")).toEqual({
      id: "nodes",
      label: "Nodes running",
      value: "1 of 2",
      status: "warning",
      detail: "Not running: rabbit@b. The totals may leave out what a stopped node holds.",
    });
    const two = await overviewOf(["monitoring"], BUSY, [down("rabbit@b"), node("rabbit@a", {}), down("rabbit@c")]);
    expect(two.metric("nodes")?.detail).toStartWith("Not running: rabbit@b, rabbit@c. The totals");
    // The SDK refuses a detail past 512 characters, and the whole overview with it.
    const long = (letter: string) => `rabbit@${letter.repeat(240)}`;
    const many = await overviewOf(
      ["monitoring"],
      BUSY,
      ["b", "c", "d"].map((letter) => down(long(letter))),
    );
    expect(many.metric("nodes")).toMatchObject({ value: "0 of 3" });
    expect(many.metric("nodes")?.detail).toStartWith(`Not running: ${long("b")} and 2 more. The totals`);
    expect(many.metric("nodes")?.detail?.length).toBeLessThanOrEqual(512);
    expect((await overviewOf(["management"], BUSY)).metric("nodes")).toBeUndefined();
  });

  test("a node that is down, or whose disk the broker cannot measure, gives no figure and no 0", async () => {
    // Measured on 4.2.9 and 4.4.1 where df fails: a free disk of 0 and no alarm.
    const { metric, metrics } = await overviewOf(["monitoring"], BUSY, [
      { name: "rabbit@down", running: false },
      node("rabbit@a", { disk_free: 0 }),
    ]);
    expect(metric("memory")?.detail).toStartWith("rabbit@a,");
    expect(metric("disk-free")).toBeUndefined();
    const down = await overviewOf(["monitoring"], BUSY, [{ name: "rabbit@down", running: false }]);
    expect(down.metric("memory")).toBeUndefined();
    expect(metrics.length).toBe(down.metrics.length + 1);
  });

  test("what the broker has not counted is left out, never 0: no queue yet, or no delivery yet", async () => {
    const idle = { ...BUSY, message_stats: {}, queue_totals: {}, object_totals: { queues: 0, connections: 0 } };
    expect((await overviewOf(["management"], idle)).metrics.map(({ id }) => id)).toEqual(["queues", "resource-alarm"]);
    const published = { ...BUSY, message_stats: { publish_details: { rate: 8 } } };
    expect((await overviewOf(["management"], published)).metrics.map(({ id }) => id)).toEqual([
      "messages-ready",
      "messages-unacknowledged",
      "publish-rate",
      "queues",
      "resource-alarm",
    ]);
  });

  test("a broker with its statistics off says so, and shows no figure it did not send", async () => {
    // As 4.4.1 answers it with either setting; its nodes come with a name and running alone.
    const off = {
      rabbitmq_version: "4.4.1",
      management_version: "4.4.1",
      disable_stats: true,
      object_totals: { queues: 2, exchanges: 8, connections: 1 },
    };
    const { metrics } = await overviewOf(["monitoring"], off, [{ name: "rabbit@a", running: true }]);
    expect(metrics).toEqual([
      {
        id: "statistics",
        label: "Statistics",
        value: "Off",
        status: "warning",
        detail: `${STATISTICS_OFF}, so it counts no messages and no rates.`,
      },
      { id: "queues", label: "Queues and streams", value: 2, unit: "count" },
      { id: "connections", label: "Connections", value: 1, unit: "count" },
      { id: "resource-alarm", label: "Resource alarm", value: "None", status: "ok" },
      { id: "nodes", label: "Nodes running", value: "1 of 1", status: "ok" },
    ]);
  });

  test("an answer with no totals counts no queue, and says why", async () => {
    const { overview, metrics } = await overviewOf(["management"], { rabbitmq_version: "4.3.6", disable_stats: false });
    expect(metrics.map(({ id }) => id)).toEqual(["resource-alarm"]);
    expect(overview).toMatchObject({ tableCount: 0, tableCountSampledFrom: "no count, because the broker sent none" });
  });

  test("a different management version is named, one of another shape is not, and no alarm's node is", async () => {
    const other = await overviewOf(["management"], {
      ...BUSY,
      rabbitmq_version: "4.2.9",
      management_version: "4.2.10",
    });
    expect(other.overview.version).toBe("RabbitMQ 4.2.9 (management 4.2.10)");
    const odd = await overviewOf(["management"], { ...BUSY, management_version: "<b>x</b>" });
    expect(odd.overview.version).toBe("RabbitMQ 4.4.1");
    const { stub, client: c } = client();
    stub.answer(WHOAMI_KEY, jsonOk({ name: "someone", tags: ["management"] }));
    stub.answer(FULL_KEY, jsonOk(BUSY));
    stub.answer(ALARMS_KEY, jsonOk({ status: "failed", alarms: [{ node: "rabbit@x", resource: "disk" }] }, 503));
    expect(JSON.stringify(await readOverview(c))).not.toContain("rabbit@x");
  });
});

const connectionsKey = (limit: number) =>
  `GET /api/connections?columns=name,user_provided_name,user,vhost,peer_host,peer_port,state,channels&page=1&page_size=${limit}&sort=channels&sort_reverse=true`;
const pageOf = (items: readonly object[]) => jsonOk({ filtered_count: items.length, items });

describe("readSessions", () => {
  const opened = {
    name: "172.17.0.1:55662 -> 172.17.0.2:5672",
    user_provided_name: "order-worker",
    user: "orders",
    vhost: "shop",
    peer_host: "172.17.0.1",
    peer_port: 55_662,
    state: "running",
    channels: 2,
  };
  /** The sessions a user with `tags` is answered where the broker lists `items`. */
  const sessionsOf = async (tags: readonly string[], items: readonly object[], off = false, limit = 50) => {
    const { stub, client: c } = client();
    stub.answer(WHOAMI_KEY, jsonOk({ name: "someone", tags }));
    stub.answer(connectionsKey(limit), pageOf(items));
    stub.answer(STATISTICS_KEY, jsonOk({ disable_stats: off }));
    return { stub, read: readSessions(c, limit) };
  };

  test("one row for each client connection, with its own name, address and state", async () => {
    const { stub, read } = await sessionsOf(["monitoring"], [opened, { ...opened, name: "b", state: "blocked" }]);
    const row = {
      pid: "172.17.0.1:55662 -> 172.17.0.2:5672",
      user: "orders",
      database: "shop",
      applicationName: "order-worker",
      clientAddr: "172.17.0.1:55662",
      state: "running",
      activity: "active",
      query: "2 channels",
      duration: "N/A",
      durationMs: 0,
      blocked: false,
    } as const;
    expect(await read).toEqual([row, { ...row, pid: "b", state: "blocked", activity: "waiting", blocked: true }]);
    expect(stub.keys()).toEqual([WHOAMI_KEY, connectionsKey(50)]);
  });

  test("the broker's own words are kept, each on the card it belongs to", async () => {
    const words = ["running", "flow", "blocking", "blocked", "starting", "closing", "a-later-word"];
    const { read } = await sessionsOf(
      ["administrator"],
      words.map((state) => ({ ...opened, state })),
    );
    expect((await read).map(({ state, activity, blocked }) => [state, activity, blocked])).toEqual([
      ["running", "active", false],
      ["flow", "active", false],
      // Every connection is this while an alarm is on, until it publishes: a consumer goes on being delivered to.
      ["blocking", "active", false],
      ["blocked", "waiting", true],
      ["starting", "other", false],
      ["closing", "other", false],
      ["a-later-word", "other", false],
    ]);
  });

  test("a connection with nothing but a name, as with the statistics off, is on no card, so none is counted as 0", async () => {
    const { read } = await sessionsOf(["monitoring"], [{ name: "shovel", peer_host: "undefined", channels: 1 }]);
    expect(await read).toEqual([
      {
        pid: "shovel",
        user: "N/A",
        database: "N/A",
        state: "N/A",
        query: "1 channel",
        duration: "N/A",
        durationMs: 0,
      },
    ]);
    const bare = await sessionsOf(["monitoring"], [{ name: "amqp" }]);
    expect((await bare.read)[0]?.query).toBe("");
  });

  test("a user without the tag is told which one it needs, and no connection is asked for", async () => {
    const { stub, read } = await sessionsOf(["management"], [opened]);
    expect((await rejected(read)).message).toBe(
      "The broker lists every client's connection only to a user with the monitoring or the administrator tag, which this user does not have.",
    );
    expect(stub.keys()).toEqual([WHOAMI_KEY]);
  });

  test("an empty list is the broker's word unless its statistics are off", async () => {
    expect(await (await sessionsOf(["monitoring"], [])).read).toEqual([]);
    const { read } = await sessionsOf(["monitoring"], [], true);
    expect((await rejected(read)).message).toBe(
      `${STATISTICS_OFF}, so this empty answer does not say that there are no connections.`,
    );
  });

  test("a page is the most it asks for", async () => {
    const { stub, client: c } = client();
    stub.answer(WHOAMI_KEY, jsonOk({ name: "someone", tags: ["monitoring"] }));
    stub.answer(connectionsKey(500), pageOf([opened]));
    expect(await readSessions(c, 1_000)).toHaveLength(1);
  });
});

describe("readQueueStats", () => {
  const QUEUES_KEY =
    "GET /api/queues?columns=vhost,name,type,state,messages,messages_ready,messages_unacknowledged,consumers,consumer_capacity,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate,message_stats.ack_details.rate&page=1&page_size=100&sort=messages_ready&sort_reverse=true";
  const statsOf = async (items: readonly object[], off = false) => {
    const { stub, client: c } = client();
    stub.answer(QUEUES_KEY, pageOf(items));
    stub.answer(STATISTICS_KEY, jsonOk({ disable_stats: off }));
    return { stub, read: readQueueStats(c) };
  };

  test("the 100 queues with the most messages ready, in the broker's order, with their messages and bytes", async () => {
    const { stub, read } = await statsOf([
      { vhost: "shop", name: "orders", type: "quorum", messages: 420, messages_ready: 400, message_bytes: 2_048 },
      { vhost: "/", name: "log", type: "stream", messages: 9, messages_ready: 9 },
      { vhost: "/", name: "just-declared", type: "classic" },
    ]);
    expect(await read).toEqual([
      {
        schemaName: "shop",
        tableName: "orders",
        rowCount: 420,
        tableSize: "2 KB",
        tableSizeBytes: 2_048,
        totalSize: "2 KB",
        totalSizeBytes: 2_048,
      },
      { schemaName: "/", tableName: "log", rowCount: 9, totalSize: "N/A", totalSizeBytes: 0 },
      { schemaName: "/", tableName: "just-declared", totalSize: "N/A", totalSizeBytes: 0 },
    ]);
    expect(stub.keys()).toEqual([QUEUES_KEY]);
  });

  test("rows with no figure at all are the broker's statistics off, which is said in place of a list", async () => {
    const bare = [{ vhost: "/", name: "orders", type: "classic" }];
    expect((await rejected((await statsOf(bare, true)).read)).message).toBe(
      `${STATISTICS_OFF}, so it sent no figures of its queues.`,
    );
    expect(await (await statsOf(bare)).read).toHaveLength(1);
    const none = await statsOf([], true);
    expect(await none.read).toEqual([]);
    expect(none.stub.keys()).toEqual([QUEUES_KEY]);
  });
});

describe("the panels through the served record", () => {
  const COLUMNS =
    "columns=vhost,name,type,state,messages,messages_ready,messages_unacknowledged,consumers,consumer_capacity,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate,message_stats.ack_details.rate&page=1&page_size=100&sort=messages_ready&sort_reverse=true";
  const ORDERS = { vhost: "shop", name: "orders", type: "classic", messages: 4, messages_ready: 4, message_bytes: 8 };

  async function opened() {
    const stub = createManagementStub({
      [WHOAMI_KEY]: jsonOk({ name: "watcher", tags: ["monitoring"] }),
      [VERSION_KEY]: jsonOk({ rabbitmq_version: "4.4.1", product_name: "RabbitMQ" }),
      [FULL_KEY]: jsonOk(BUSY),
      [ALARMS_KEY]: jsonOk({ status: "ok" }),
      [NODES_KEY]: jsonOk([node("rabbit@a", {})]),
    });
    const record = served(rabbitmqProviderImpl({ managementTransport: stub.factory }) as ProviderImpl<unknown>);
    const { handle } = await record.open(openContext({ connection: { amqpPort: "" } }));
    const read = record.monitoring?.panel;
    if (read === undefined) throw new Error("the record serves no monitoring");
    return { stub, panel: async (request: MonitoringPanelRequest) => read(handle, request, callContext()) };
  }

  test("the overview answers the broker's figures", async () => {
    const { panel } = await opened();
    expect(await panel({ panel: "overview" })).toMatchObject({
      overview: { version: "RabbitMQ 4.4.1", activeConnections: 2, metrics: { length: 11 } },
    });
  });

  test("the sessions panel lists as many connections as it is asked for", async () => {
    const { stub, panel } = await opened();
    stub.answer(connectionsKey(7), pageOf([{ name: "c", state: "running", channels: 1 }]));
    expect(await panel({ panel: "activeSessions", limit: 7 })).toMatchObject({
      activeSessions: [{ pid: "c", activity: "active" }],
    });
  });

  test("the tables panel lists every virtual host's queues, or the ones of the schema it is asked for", async () => {
    const { stub, panel } = await opened();
    stub.answer(`GET /api/queues?${COLUMNS}`, pageOf([ORDERS, { ...ORDERS, vhost: "/", name: "log" }]));
    stub.answer(`GET /api/queues/shop?${COLUMNS}`, pageOf([ORDERS]));
    expect(await panel({ panel: "tables" })).toMatchObject({ tables: [{ schemaName: "shop" }, { schemaName: "/" }] });
    expect(await panel({ panel: "tables", schema: "shop" })).toEqual({
      tables: [expect.objectContaining({ schemaName: "shop", tableName: "orders", rowCount: 4 })],
    });
  });

  test("another failure of a schema's listing is said as it is, never as a missing virtual host", async () => {
    const { stub, panel } = await opened();
    stub.answer(`GET /api/queues/shop?${COLUMNS}`, jsonOk({ error: "internal" }, 500));
    const { message } = await rejected(panel({ panel: "tables", schema: "shop" }));
    expect(message).not.toContain("does not exist");
    expect(message).toContain("500");
  });

  test("a schema the broker does not show this user is refused by its name, never shown as empty", async () => {
    const { stub, panel } = await opened();
    stub.answer(`GET /api/queues/none?${COLUMNS}`, jsonOk({ error: "not_found", reason: "Not Found" }, 404));
    expect((await rejected(panel({ panel: "tables", schema: "none" }))).message).toStartWith(
      'Virtual host "none" does not exist, or this user has no permissions on it',
    );
  });
});
