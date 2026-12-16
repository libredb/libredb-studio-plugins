import { unbracketed } from "./connection";

/** The operations `probeMaintenance` measures: `kill` takes a backend's pid, not a table. */
export type MeasuredMaintenanceOperation = "vacuum" | "analyze" | "reindex";

/** Where a server accepts one maintenance operation: on a row of the tree, over the whole database, or neither. */
export interface MeasuredMaintenancePlacements {
  readonly perEntity: boolean;
  readonly global: boolean;
}

/** What the maintenance probe measures for each probed operation. */
export type MeasuredMaintenanceMap = Partial<Record<MeasuredMaintenanceOperation, MeasuredMaintenancePlacements>>;

/** Maximum number of server entries retained by the module-level maintenance-probe cache. */
export const MAINTENANCE_PROBE_CACHE_MAX_ENTRIES = 128;

/**
 * Inputs identifying the connected server endpoint for maintenance-probe caching.
 *
 * Credentials, usernames, and raw connection strings are intentionally excluded. Behind a pooler or load balancer
 * that routes one endpoint to heterogeneous backends, the key narrows differences via the complete `version()` text
 * read on the same client, though identical-version backends behind one endpoint still cannot be distinguished.
 */
export interface MaintenanceProbeKeyInput {
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly database: string | undefined;
  readonly version: string | undefined;
}

/**
 * Builds a deterministic, collision-free cache key from the effective host, port, database, and full `version()` text,
 * or returns `undefined` when any component cannot be safely established.
 */
export function maintenanceProbeCacheKey(input: MaintenanceProbeKeyInput): string | undefined {
  if (typeof input.host !== "string" || input.host.length === 0) return undefined;
  const host = unbracketed(input.host).toLowerCase();
  if (host.length === 0) return undefined;
  if (typeof input.port !== "number" || !Number.isInteger(input.port) || input.port <= 0) return undefined;
  if (typeof input.database !== "string" || input.database.length === 0) return undefined;
  if (typeof input.version !== "string" || input.version.length === 0) return undefined;
  return JSON.stringify([host, input.port, input.database, input.version]);
}

function cloneMeasured(measured: MeasuredMaintenanceMap): MeasuredMaintenanceMap {
  const copy: MeasuredMaintenanceMap = {};
  for (const [operation, placements] of Object.entries(measured) as [
    MeasuredMaintenanceOperation,
    MeasuredMaintenancePlacements | undefined,
  ][]) {
    if (placements !== undefined) {
      copy[operation] = { perEntity: placements.perEntity, global: placements.global };
    }
  }
  return copy;
}

/**
 * Bounded LRU cache backed by a JavaScript `Map` (insertion order = least recently used to most recently used).
 * Only defined measurements (including `MAINTENANCE_UNMEASURED`) are stored; `undefined` is never cached.
 */
export class MaintenanceProbeCache {
  private readonly entries = new Map<string, MeasuredMaintenanceMap>();

  constructor(private readonly maxEntries: number = MAINTENANCE_PROBE_CACHE_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`MaintenanceProbeCache maxEntries must be a positive integer, got ${String(maxEntries)}`);
    }
  }

  /** Number of entries currently stored in the cache. */
  public get size(): number {
    return this.entries.size;
  }

  /** Returns the cached capabilities for `key` and refreshes its recency, or `undefined` on a miss. */
  public get(key: string): MeasuredMaintenanceMap | undefined {
    const entry = this.entries.get(key);
    // Explicit undefined check so an all-false measurement (`MAINTENANCE_UNMEASURED`) is treated as a hit.
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return cloneMeasured(entry);
  }

  /** Stores `measured` under `key`, evicting the least recently used entry when capacity is reached. */
  public set(key: string, measured: MeasuredMaintenanceMap): void {
    const stored = cloneMeasured(measured);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(key, stored);
  }

  /** Drops all cached entries. */
  public clear(): void {
    this.entries.clear();
  }
}

/** Process-wide maintenance-probe cache shared across PostgreSQL sessions in Studio. */
const maintenanceProbeCache = new MaintenanceProbeCache();

/** Reads a cached maintenance measurement for `key`, refreshing LRU recency on hit. */
export function getCachedMaintenanceProbe(key: string): MeasuredMaintenanceMap | undefined {
  return maintenanceProbeCache.get(key);
}

/** Stores a measured maintenance result (including `MAINTENANCE_UNMEASURED`) under `key`. */
export function setCachedMaintenanceProbe(key: string, measured: MeasuredMaintenanceMap): void {
  maintenanceProbeCache.set(key, measured);
}

/** Clears the module-level maintenance-probe cache; intended for test isolation. */
export function clearMaintenanceProbeCache(): void {
  maintenanceProbeCache.clear();
}
