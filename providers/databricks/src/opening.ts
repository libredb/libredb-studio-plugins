/**
 * The warehouse as Databricks describes it, read by the open, health and the overview: a GET, so none of them starts
 * it. A token may run statements on a warehouse it may not read, so a refusal of that read leaves the state unknown and
 * the session open, once Unity Catalog took the token.
 */
import type { JsonObject, Send } from "./client";
import { configError, DatabricksError, isPermissionRefusal } from "./errors";
import { notDatabricks, quoted } from "./refusals";

export interface WarehouseState {
  readonly name: string | undefined;
  readonly state: string | undefined;
  readonly size: string | undefined;
  readonly type: string | undefined;
  readonly serverless: boolean;
  readonly clusters: number | undefined;
  /** The minutes without a statement after which it stops, 0 for never. */
  readonly autoStopMinutes: number | undefined;
  readonly channel: string | undefined;
  readonly version: string | undefined;
}

const NOT_THERE = "This workspace has no SQL warehouse with this ID, or the principal may not see it (CAN USE).";
const GOING = "This SQL warehouse is being deleted.";
const NEITHER =
  "This token may read neither the warehouse nor Unity Catalog. It needs the scopes sql and unity-catalog.";
/** The longest text of the warehouse that is shown. */
const MAX_TEXT = 256;

const countOf = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

/** The warehouse's state, or undefined where this token may not read it. */
export async function readWarehouseState(
  send: Send,
  id: string,
  secretForms: readonly string[],
): Promise<WarehouseState | undefined> {
  let body: JsonObject;
  try {
    ({ body } = await send({ operation: "warehouse", parts: [id] }));
  } catch (error) {
    if (isPermissionRefusal(error)) return undefined;
    if (error instanceof DatabricksError && error.facts.status === 404) throw configError(NOT_THERE);
    throw error;
  }
  const textOf = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? quoted(value, secretForms).slice(0, MAX_TEXT) : undefined;
  const { id: named, name, state, cluster_size, warehouse_type, enable_serverless_compute, channel } = body;
  if (typeof named !== "string") throw notDatabricks();
  if (state === "DELETED" || state === "DELETING") throw configError(GOING);
  const { name: channelName, dbsql_version: version } = (
    typeof channel === "object" && channel !== null ? channel : {}
  ) as JsonObject;
  return {
    name: textOf(name),
    state: textOf(state),
    size: textOf(cluster_size),
    type: textOf(warehouse_type),
    serverless: enable_serverless_compute === true,
    clusters: countOf(body.num_clusters),
    autoStopMinutes: countOf(body.auto_stop_mins),
    channel: textOf(channelName),
    version: textOf(version),
  };
}

/** The first read of a session, which refuses a token that is good for nothing here. */
export async function openWarehouse(
  send: Send,
  id: string,
  secretForms: readonly string[],
): Promise<WarehouseState | undefined> {
  const state = await readWarehouseState(send, id, secretForms);
  if (state !== undefined) return state;
  try {
    await send({ operation: "catalogs", query: { max_results: "1" } });
  } catch (error) {
    throw isPermissionRefusal(error) ? new DatabricksError("permission", NEITHER) : error;
  }
  return undefined;
}
