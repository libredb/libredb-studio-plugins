/**
 * What the server states of itself: its version, health and the overview. A figure that cannot be read for the tenant
 * is left out and never answered as 0. What the process says of itself, at `/metrics`, is not asked for, since it tells
 * of every tenant together.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { countedOf, isObject } from "./answer";
import type { Send } from "./client";
import { isRefusal, isStorageGone, notVictoriaLogs, VictoriaLogsError } from "./errors";
import { TREE_HOURS } from "./functions";
import { lastHours, listFields } from "./objects";

const VERSION = /^v([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}[0-9A-Za-z.+-]{0,40})$/;
const OLDEST_MINOR = 40;
const TOO_OLD = `This server is older than VictoriaLogs 1.${OLDEST_MINOR}.0, the oldest version this provider reads.`;

/** The stream fields of the last hour: a small request that needs the sign-in and the tenant. */
async function reach(send: Send): Promise<void> {
  countedOf((await send({ route: "fields", params: { query: "*", ...lastHours(1) } })).data);
}

/** Whether `version` is known and at least 1.`minor`. */
function isAtLeast(version: string | undefined, minor: number): boolean {
  const [major = 0, own = 0] = (version ?? "").split(".", 2).map(Number);
  return major > 1 || (major === 1 && own >= minor);
}

/** What the server calls itself, undefined where a gateway keeps it. An old server does not have the address. */
async function statedVersion(send: Send): Promise<string | undefined> {
  try {
    const { data } = await send({ route: "buildInfo" });
    const { version } = isObject(data?.data) ? data.data : {};
    return typeof version === "string" ? VERSION.exec(version)?.[1] : undefined;
  } catch (error) {
    if (!isRefusal(error)) throw error;
    if (error.facts.unknownPath === true) throw new VictoriaLogsError("connection", TOO_OLD);
    return undefined;
  }
}

/** The server's version, once it let the connection in; undefined where it is not told. */
export async function readVersion(send: Send): Promise<string | undefined> {
  // A connection that is not let in is told so, whatever the version is.
  const stated = statedVersion(send);
  stated.catch(() => undefined);
  try {
    await reach(send);
  } catch (error) {
    // The sign-in passed, and a query may allow an answer without that part.
    if (!isStorageGone(error)) throw error;
  }
  const version = await stated;
  if (version !== undefined && !isAtLeast(version, OLDEST_MINOR)) throw new VictoriaLogsError("connection", TOO_OLD);
  return version;
}

/** Whether the newest lines are asked for ordered by their stream too, which a server whose version is not known is. */
export const sortsByStream = (version: string | undefined): boolean => !isAtLeast(version, 54);

export async function readHealth(send: Send, version: string | undefined): Promise<HealthInfo> {
  const started = performance.now();
  await reach(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "VictoriaLogs" : `VictoriaLogs ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const COUNTS = "* | count() lines, count_uniq(_stream_id) streams";
const WHOLE = /^[0-9]{1,15}$/;

/** The lines and the streams of the last day. */
async function countAll(send: Send): Promise<Readonly<Record<"lines" | "streams", number>>> {
  const { lines: rows } = await send({ route: "query", params: { query: COUNTS, ...lastHours(TREE_HOURS) } });
  const [lines = "", streams = ""] = ["lines", "streams"].map((name) => rows[0]?.get(name));
  if (!WHOLE.test(lines) || !WHOLE.test(streams)) throw notVictoriaLogs();
  return { lines: Number(lines), streams: Number(streams) };
}

/** What `reading` answers, or undefined where it failed for a reason of its own. */
async function figure<T>(reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading;
  } catch (error) {
    if (error instanceof VictoriaLogsError && error.kind !== "cancelled") return undefined;
    throw error;
  }
}

export async function readOverview(send: Send, version: string | undefined): Promise<DatabaseOverview> {
  const [fields, counts] = await Promise.all([listFields(send), figure(countAll(send))]);
  const metrics: OverviewMetric[] = [
    { id: "stream-fields", label: `Stream fields, last ${TREE_HOURS} hours`, value: fields.length },
  ];
  if (counts !== undefined) {
    metrics.push(
      { id: "lines", label: `Lines, last ${TREE_HOURS} hours`, value: counts.lines },
      { id: "streams", label: `Streams, last ${TREE_HOURS} hours`, value: counts.streams },
    );
  }
  return {
    version: version ?? "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    tableCountSampledFrom: "not published by this server",
    indexCount: 0,
    metrics,
  };
}
