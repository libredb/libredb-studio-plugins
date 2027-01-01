/**
 * What the server states of itself: its version, health and the overview. A figure it does not publish for a tenant is
 * left out and never answered as 0; how long it runs and what it holds are told of the process alone, at addresses the
 * package does not ask.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { isObject, objectsOf, textsOf } from "./answer";
import type { Send } from "./client";
import { isRefusal, notLoki } from "./errors";
import { TREE_HOURS } from "./functions";
import { lastHours } from "./objects";

const VERSION = /^[0-9A-Za-z.+-]{1,60}$/;

/** The labels of the last hour: a small request that needs the sign-in and the tenant. */
async function reach(send: Send): Promise<void> {
  textsOf((await send({ route: "labels", params: lastHours(1) })).data);
}

/** The server's version, once it let the connection in; undefined where a gateway keeps it. */
export async function readVersion(send: Send): Promise<string | undefined> {
  const [, version] = await Promise.all([
    reach(send),
    send({ route: "buildInfo" }).then(
      ({ data }) => (isObject(data) ? data.version : undefined),
      (error: unknown) => {
        if (!isRefusal(error)) throw error;
        return undefined;
      },
    ),
  ]);
  return typeof version === "string" && VERSION.test(version) ? version : undefined;
}

/**
 * Whether a full answer of several streams is asked for again, up to its last line: on a server before 3.7, and where
 * the version is not known.
 */
export function asksTwice(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return !(major > 3 || (major === 3 && minor >= 7));
}

export async function readHealth(send: Send, version: string | undefined): Promise<HealthInfo> {
  const started = performance.now();
  await reach(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Loki" : `Loki ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

async function countLabels(send: Send): Promise<number> {
  return textsOf((await send({ route: "labels", params: lastHours(TREE_HOURS) })).data).length;
}

const isFigure = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The values of the labels together, as the server estimates them: one whose values are all numbers or ids is not in it. */
async function countAllValues(send: Send): Promise<number> {
  const { data } = await send({ route: "detectedLabels", params: lastHours(TREE_HOURS) });
  if (!isObject(data)) throw notLoki();
  return objectsOf(data.detectedLabels).reduce(
    (sum, { cardinality }) => sum + (isFigure(cardinality) ? cardinality : 0),
    0,
  );
}

async function limitsOf(send: Send): Promise<Readonly<Record<string, unknown>>> {
  const { data } = await send({ route: "limits" });
  const { limits } = isObject(data) ? data : {};
  return isObject(limits) ? limits : {};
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

export async function readOverview(send: Send, version: string | undefined): Promise<DatabaseOverview> {
  const [labels, values, limits = {}] = await eachStated([countLabels(send), countAllValues(send), limitsOf(send)]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined) => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  const limit = (name: string) => (isFigure(limits[name]) ? limits[name] : undefined);
  metric("labels", "Labels", labels);
  metric("line-limit", "Most lines a request", limit("max_entries_limit_per_query"));
  metric("series-limit", "Most series a query", limit("max_query_series"));
  return {
    version: version ?? "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: values ?? 0,
    tableCountSampledFrom:
      values === undefined
        ? "not published by this server"
        : `the server's estimate for the last ${TREE_HOURS} hours, without labels whose values are all numbers or ids`,
    indexCount: 0,
    metrics,
  };
}
