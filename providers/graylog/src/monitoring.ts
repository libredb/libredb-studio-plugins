/** What the server states of itself: its version, health and the overview. A figure that is refused is left out. */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { isObject } from "./answer";
import type { Send } from "./client";
import { isRefusal, notGraylog } from "./errors";
import { RECENT_HOURS } from "./functions";
import { listStreams } from "./objects";
import { countOf, findMessages } from "./search";
import { readStorage } from "./storage";
import { nowMillis } from "./times";

const VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}[0-9A-Za-z.+-]{0,60}$/;

/** The server's version, without the mark of its build; only a sign-in the server takes is told. */
export async function readVersion(send: Send): Promise<string> {
  const { data } = await send({ route: "system" });
  const { version } = isObject(data) ? data : {};
  if (typeof version !== "string" || !VERSION.test(version)) throw notGraylog();
  return version.replace(/\+.*$/, "");
}

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  const version = await readVersion(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Graylog ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

async function countRecent(send: Send): Promise<number> {
  const end = nowMillis();
  const scope = { query: "*", start: end - RECENT_HOURS * 3_600_000, end, streams: [] };
  const { result } = await findMessages(send, scope, { offset: 0, limit: 1, newestFirst: true });
  return countOf(result.total_results);
}

/** The figure of each reading, undefined for one that was refused; where every one was, the first refusal is thrown. */
async function eachStated<A, B, C>(readings: readonly [Promise<A>, Promise<B>, Promise<C>]) {
  const settled = await Promise.allSettled(readings);
  const failures = settled.flatMap((each) => (each.status === "rejected" ? [each.reason as unknown] : []));
  const failure = failures.length === settled.length ? failures[0] : failures.find((error) => !isRefusal(error));
  if (failure !== undefined) throw failure;
  const [a, b, c] = settled;
  const figure = <T>(each: PromiseSettledResult<T>): T | undefined =>
    each.status === "fulfilled" ? each.value : undefined;
  return [figure(a), figure(b), figure(c)] as const;
}

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const [streams, storage, messages] = await eachStated([listStreams(send), readStorage(send), countRecent(send)]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | string | undefined) => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  metric("streams", "Streams this sign-in may read", streams?.length);
  metric("storage", "Storage", storage?.status);
  metric("shards", "Shards without a place", storage?.unassigned);
  metric("messages", `Messages, last ${RECENT_HOURS} hours`, messages);
  return {
    version,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: streams?.length ?? 0,
    ...(streams === undefined ? { tableCountSampledFrom: "not told to this sign-in" } : {}),
    indexCount: 0,
    metrics,
  };
}
