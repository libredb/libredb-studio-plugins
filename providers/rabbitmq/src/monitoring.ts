/**
 * The version rule, health and the monitoring panels of a RabbitMQ connection, from the management API alone.
 *
 * `rabbitmq_version` is read only through its shape, `^(\d{1,4})\.(\d{1,4})\.(\d{1,4})` with an optional suffix, and
 * compared by its three numbers, so 4.10.0 is above 4.2.0 and 4.2.0-rc.1 is 4.2.0; a value of another shape is never
 * shown. Health is one GET of the version.
 *
 * The overview holds the broker's own figures as `metrics`: the waiting messages, the rates, the queues and the alarm
 * state, and for a user with the monitoring or the administrator tag the connections, how many nodes run and the nodes
 * in alarm or nearest to their limits. To any other user the broker answers 401 for the nodes and counts that user's
 * own connections alone, so those are left out. A figure the broker did not send is left out too, never 0, and a broker
 * with its statistics off says so. The size card's text stays the alarm state, for a host that draws no metrics.
 *
 * The sessions are the clients' connections and the tables the queues with the most messages ready. Where the broker
 * would answer less than that, for want of a tag or of its statistics, the panel is refused with the reason.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  OverviewMetricStatus,
  OverviewMetricUnit,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import {
  ALARM_CAUTION,
  emptyWithoutStatistics,
  NO_ALARM_STATUS,
  nodesDown,
  OVERVIEW_COUNT_NOT_SENT,
  OVERVIEW_OF_THE_USER,
  OVERVIEW_WITHOUT_STATISTICS,
  queryError,
  QUEUES_WITHOUT_STATISTICS,
  SESSIONS_NEED_A_TAG,
  typedVhostRefused,
  versionTooOld,
  versionUnreadable,
  VhostAccessError,
} from "./errors";
import {
  RABBITMQ_DISK_WARNING,
  RABBITMQ_LISTING_PAGE_SIZE,
  RABBITMQ_MEMORY_WARNING,
  RABBITMQ_MIN_VERSION,
  RABBITMQ_QUEUE_STATS_ROWS,
} from "./limits";
import type { BrokerRow, GetOptions, ManagementClient } from "./management/client";

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})([-+][0-9A-Za-z.+-]{0,64})?$/;

function numbers(version: string): readonly [number, number, number] | undefined {
  const match = VERSION.exec(version);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** The version when it has the shape and is at least the floor; refuses otherwise, naming it only after the check. */
export function supportedVersion(version: string): string {
  const found = numbers(version);
  if (found === undefined) throw versionUnreadable();
  const floor = numbers(RABBITMQ_MIN_VERSION) as readonly [number, number, number];
  for (let i = 0; i < 3; i++) {
    if (found[i] > floor[i]) return version;
    if (found[i] < floor[i]) throw versionTooOld(version);
  }
  return version;
}

/** One GET of the version; the broker answering it is the health. */
export async function readHealth(client: ManagementClient, options?: GetOptions): Promise<HealthInfo> {
  supportedVersion((await client.get("overview-version", {}, options)).version);
  // No count of connections: a management user sees only its own, which is not the broker's figure.
  return { databaseSize: "N/A", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] };
}

/** A figure as a list of one, or of none where the broker sent none. */
function figure(
  id: string,
  label: string,
  value: number | null,
  unit: OverviewMetricUnit,
  detail?: string,
): OverviewMetric[] {
  return value === null ? [] : [{ id, label, value, unit, ...(detail === undefined ? {} : { detail }) }];
}

/** A node's figure and its limit. */
interface Gauge {
  readonly node: string;
  readonly value: number;
  readonly limit: number;
  readonly alarm: boolean;
}

/** The gauges of the nodes that published both figures: a node that is down has neither. */
function gauges(nodes: readonly BrokerRow[], value: string, limit: string, alarm: string): Gauge[] {
  return nodes.flatMap((row) =>
    row[value] === null || row[limit] === null
      ? []
      : [
          {
            node: String(row.name),
            value: Number(row[value]),
            limit: Number(row[limit]),
            alarm: row[alarm] === true,
          },
        ],
  );
}

const status = (alarm: boolean, near: boolean): OverviewMetricStatus => (alarm ? "critical" : near ? "warning" : "ok");

/** The part of its limit a node's memory fills, at most 1, which a limit of 0 always is. */
const filled = ({ value, limit }: Gauge): number => (value >= limit ? 1 : value / limit);

/** How many times its disk limit a node has free. */
const spare = ({ value, limit }: Gauge): number => (limit === 0 ? Number.MAX_VALUE : value / limit);

/** Why a node is the one shown. */
const place = ({ node, alarm }: Gauge): string =>
  `${node}, ${alarm ? "a node in alarm" : "the node nearest to its limit"}`;

/** The gauge to show: one in alarm before any other, then the nearest to its limit by what its status is judged by. */
function nearest(all: readonly Gauge[], distance: (gauge: Gauge) => number): Gauge | undefined {
  return all.toSorted((left, right) => Number(right.alarm) - Number(left.alarm) || distance(left) - distance(right))[0];
}

/**
 * How many nodes run, and the node nearest to its memory limit and the one nearest to its disk limit, which can be
 * two. The totals leave out what a stopped node holds, so one is said by name.
 */
function nodeMetrics(nodes: readonly BrokerRow[]): OverviewMetric[] {
  const down = nodes.filter((row) => row.running !== true).map((row) => String(row.name));
  const memory = nearest(gauges(nodes, "memory_used", "memory_limit", "memory_alarm"), (gauge) => 1 - filled(gauge));
  // A free disk of 0 with no alarm is a node whose disk monitor cannot measure it, as measured where df fails.
  const disk = nearest(
    gauges(nodes, "disk_free", "disk_free_limit", "disk_free_alarm").filter(({ value, alarm }) => value > 0 || alarm),
    spare,
  );
  return [
    ...(nodes.length === 0
      ? []
      : [
          {
            id: "nodes",
            label: "Nodes running",
            value: `${nodes.length - down.length} of ${nodes.length}`,
            status: status(false, down.length > 0),
            ...(down.length === 0 ? {} : { detail: nodesDown(down) }),
          },
        ]),
    ...(memory === undefined
      ? []
      : [
          {
            id: "memory",
            label: "Memory used",
            value: Math.round(filled(memory) * 1_000) / 10,
            unit: "percent" as const,
            status: status(memory.alarm, filled(memory) >= RABBITMQ_MEMORY_WARNING),
            detail: `${place(memory)}: ${formatBytes(memory.value)} of ${formatBytes(memory.limit)}.`,
          },
        ]),
    ...(disk === undefined
      ? []
      : [
          {
            id: "disk-free",
            label: "Disk free",
            value: disk.value,
            unit: "bytes" as const,
            status: status(disk.alarm, spare(disk) < RABBITMQ_DISK_WARNING),
            detail: `${place(disk)}; its limit is ${formatBytes(disk.limit)}.`,
          },
        ]),
  ];
}

export async function readOverview(client: ManagementClient): Promise<DatabaseOverview> {
  const [overview, alarms, { monitoring }] = await Promise.all([
    client.get("overview-full", {}),
    client.get("alarms", {}),
    client.get("whoami", {}),
  ]);
  const version = supportedVersion(overview.version);
  const nodes = monitoring ? await client.get("nodes", {}) : [];
  const management = overview.managementVersion;
  const shown =
    management !== null && management !== version && numbers(management) !== undefined
      ? `RabbitMQ ${version} (management ${management})`
      : `RabbitMQ ${version}`;
  const { queues } = overview;
  const connections = monitoring ? overview.connections : null;
  const of = monitoring ? undefined : OVERVIEW_OF_THE_USER;
  return {
    version: shown,
    uptime: "N/A",
    ...(connections === null ? {} : { activeConnections: connections }),
    maxConnections: 0,
    databaseSize: alarms.active ? ALARM_CAUTION : NO_ALARM_STATUS,
    tableCount: queues ?? 0,
    ...(queues === null ? { tableCountSampledFrom: OVERVIEW_COUNT_NOT_SENT } : {}),
    indexCount: 0,
    metrics: [
      ...(overview.statisticsOff
        ? [
            {
              id: "statistics",
              label: "Statistics",
              value: "Off",
              status: "warning" as const,
              detail: OVERVIEW_WITHOUT_STATISTICS,
            },
          ]
        : []),
      ...figure("messages-ready", "Messages ready", overview.messagesReady, "count", of),
      ...figure("messages-unacknowledged", "Messages unacknowledged", overview.messagesUnacknowledged, "count", of),
      ...figure("publish-rate", "Publish rate", overview.publishRate, "per-second", of),
      ...figure("deliver-rate", "Deliver rate", overview.deliverRate, "per-second", of),
      ...figure("acknowledge-rate", "Acknowledge rate", overview.acknowledgeRate, "per-second", of),
      ...figure("queues", "Queues and streams", queues, "count", of),
      ...figure("connections", "Connections", connections, "count"),
      alarms.active
        ? {
            id: "resource-alarm",
            label: "Resource alarm",
            value: "Active",
            status: "critical",
            detail: ALARM_CAUTION,
          }
        : { id: "resource-alarm", label: "Resource alarm", value: "None", status: "ok" },
      ...nodeMetrics(nodes),
    ],
  };
}

const NOT_REPORTED = "N/A";
/** The broker's word for a connection it takes no more messages from. */
const BLOCKED = "blocked";
/**
 * Its words for one that works. "flow" is one it slows down for a moment, and "blocking" is an AMQP 0-9-1 one that has
 * not published since an alarm began: a consumer stays in it and goes on being delivered to (measured on 4.4.1).
 */
const WORKING: ReadonlySet<unknown> = new Set(["running", "flow", "blocking"]);

const textOr = (value: unknown): string => (typeof value === "string" ? value : NOT_REPORTED);

/**
 * One client connection as a session: the broker times none, so no duration is stated. It sends no state of most with
 * its statistics off, nor of a new MQTT or stream client's for about 5 s; such a row is not classified, so a host does
 * not count it as 0 on each summary card.
 */
function session(row: BrokerRow): ActiveSessionDetails {
  const { user_provided_name: name, peer_host: host, peer_port: port, channels, state } = row;
  const blocked = state === BLOCKED;
  return {
    pid: String(row.name),
    user: textOr(row.user),
    database: textOr(row.vhost),
    ...(typeof name === "string" ? { applicationName: name } : {}),
    ...(typeof host === "string" ? { clientAddr: typeof port === "number" ? `${host}:${port}` : host } : {}),
    state: textOr(state),
    ...(state === null ? {} : { activity: blocked ? "waiting" : WORKING.has(state) ? "active" : "other", blocked }),
    query: typeof channels === "number" ? `${channels} channel${channels === 1 ? "" : "s"}` : "",
    duration: NOT_REPORTED,
    durationMs: 0,
  };
}

/** The clients' connections, the ones with the most channels first, for a user the broker lists every one to. */
export async function readSessions(client: ManagementClient, limit: number): Promise<ActiveSessionDetails[]> {
  if (!(await client.get("whoami", {})).monitoring) throw queryError(SESSIONS_NEED_A_TAG);
  const listing = { limit: Math.min(limit, RABBITMQ_LISTING_PAGE_SIZE) };
  const { items } = await client.get("connections-read-all", { listing });
  if (items.length === 0 && (await client.get("statistics", {})).off)
    throw queryError(emptyWithoutStatistics("connections"));
  return items.map(session);
}

/**
 * The queues and streams with the most messages ready, which `tableStatsCaption` says of the list: of `vhost`, or of
 * every virtual host whose queues the broker lists to this user.
 */
export async function readQueueStats(client: ManagementClient, vhost?: string): Promise<TableStats[]> {
  const listing = { limit: RABBITMQ_QUEUE_STATS_ROWS, sort: "messages_ready" as const };
  const { items } =
    vhost === undefined
      ? await client.get("queues-read-all", { listing })
      : await client.get("queues-read", { vhost, listing }).catch((error: unknown) => {
          throw error instanceof VhostAccessError ? typedVhostRefused(vhost) : error;
        });
  const figureless = items.length > 0 && items.every((row) => row.messages === null);
  if (figureless && (await client.get("statistics", {})).off) throw queryError(QUEUES_WITHOUT_STATISTICS);
  return items.map(({ vhost: schema, name, messages, message_bytes: bytes }) => ({
    schemaName: String(schema),
    tableName: String(name),
    ...(typeof messages === "number" ? { rowCount: messages } : {}),
    // The broker counts no bytes of a stream.
    ...(typeof bytes === "number"
      ? { tableSize: formatBytes(bytes), tableSizeBytes: bytes, totalSize: formatBytes(bytes), totalSizeBytes: bytes }
      : { totalSize: NOT_REPORTED, totalSizeBytes: 0 }),
  }));
}
