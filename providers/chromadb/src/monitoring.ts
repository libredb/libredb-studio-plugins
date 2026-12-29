/** Health and the two panels the server's own answers can fill. It publishes no size, no uptime and no sessions. */
import type { DatabaseOverview, HealthInfo, TableStats } from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal, notChroma } from "./errors";
import { countOf, eachReadable, listCollections, listDatabases } from "./objects";
import { collectionIdOf } from "./routes";

/** Whether the server says that it can serve reads. */
export async function isReady(send: Send): Promise<boolean> {
  const { status, body } = await send({ route: "healthcheck" });
  const ready = memberOf(body, "is_executor_ready");
  if (typeof ready !== "boolean") throw notChroma();
  return ready && status !== 503;
}

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  const ready = await isReady(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Chroma ${version}${ready ? "" : ", the server says it is not ready"}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The most databases whose collections are counted, and the most collections whose records are. */
const MAX_COUNTED = 100;

export async function readOverview(
  send: Send,
  { version, database }: { readonly version: string; readonly database: string | undefined },
): Promise<DatabaseOverview> {
  const names = database === undefined ? await listDatabases(send) : [database];
  // The sum over a part of the databases would be read as that of all, so there is none then.
  const counted = names.length > MAX_COUNTED ? [] : names;
  const counts = await eachReadable(counted, (name) => countOf(send, { route: "collectionsCount", database: name }));
  return {
    version,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: counts.length < names.length ? 0 : counts.reduce((total, count) => total + count, 0),
    indexCount: 0,
    metrics: database === undefined ? [{ id: "databases", label: "Databases", value: names.length }] : [],
  };
}

/** The first collections of `databases`, no more databases asked than it takes. */
async function firstCollections(send: Send, databases: readonly string[]) {
  const found: { readonly database: string; readonly name: string; readonly id: unknown }[] = [];
  let refusal: unknown;
  for (const database of databases) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the next database is asked only where this one did not fill the list.
      const collections = await listCollections(send, database);
      found.push(...collections.map(({ name, id }) => ({ database, name, id })));
    } catch (error) {
      if (!isPermissionRefusal(error)) throw error;
      refusal = error;
    }
    if (found.length >= MAX_COUNTED) break;
  }
  if (found.length === 0 && refusal !== undefined) throw refusal;
  return found.slice(0, MAX_COUNTED);
}

export async function readTables(send: Send, database: string | undefined): Promise<readonly TableStats[]> {
  const collections = await firstCollections(send, database === undefined ? await listDatabases(send) : [database]);
  return eachReadable(collections, async ({ database: schemaName, name, id }) => {
    const rowCount = await countOf(send, { route: "count", database: schemaName, id: collectionIdOf(id) });
    return { schemaName, tableName: name, rowCount, totalSize: "N/A", totalSizeBytes: 0 };
  });
}
