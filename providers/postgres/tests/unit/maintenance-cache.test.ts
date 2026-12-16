import { describe, expect, test } from "bun:test";
import {
  clearMaintenanceProbeCache,
  getCachedMaintenanceProbe,
  MAINTENANCE_PROBE_CACHE_MAX_ENTRIES,
  MaintenanceProbeCache,
  type MeasuredMaintenanceMap,
  maintenanceProbeCacheKey,
  setCachedMaintenanceProbe,
} from "../../src/maintenance-cache";

const FULL_CAPABILITIES: MeasuredMaintenanceMap = {
  vacuum: { perEntity: true, global: true },
  analyze: { perEntity: true, global: true },
  reindex: { perEntity: true, global: true },
};

const ALL_FALSE_CAPABILITIES: MeasuredMaintenanceMap = {
  vacuum: { perEntity: false, global: false },
  analyze: { perEntity: false, global: false },
  reindex: { perEntity: false, global: false },
};

describe("maintenanceProbeCacheKey", () => {
  test("builds a deterministic key from host, port, database, and full version()", () => {
    const keyA = maintenanceProbeCacheKey({
      host: "DB.Example.Test",
      port: 5432,
      database: "shop",
      version: "PostgreSQL 18.4 on x86_64-pc-linux-gnu",
    });
    const keyB = maintenanceProbeCacheKey({
      host: "db.example.test",
      port: 5432,
      database: "shop",
      version: "PostgreSQL 18.4 on x86_64-pc-linux-gnu",
    });
    expect(keyA).toBeDefined();
    expect(keyA).toBe(keyB);
  });

  test("normalizes bracketed IPv6 hosts and avoids delimiter collisions", () => {
    const ipv6Bracketed = maintenanceProbeCacheKey({
      host: "[2001:DB8::1]",
      port: 5432,
      database: "app",
      version: "PostgreSQL 18.4",
    });
    const ipv6Plain = maintenanceProbeCacheKey({
      host: "2001:db8::1",
      port: 5432,
      database: "app",
      version: "PostgreSQL 18.4",
    });
    expect(ipv6Bracketed).toBe(ipv6Plain);

    const colonA = maintenanceProbeCacheKey({
      host: "a",
      port: 5432,
      database: "b:c",
      version: "v1",
    });
    const colonB = maintenanceProbeCacheKey({
      host: "a",
      port: 5432,
      database: "b",
      version: "c:v1",
    });
    expect(colonA).not.toBe(colonB);
  });

  test("returns undefined when any required component is missing or invalid", () => {
    expect(maintenanceProbeCacheKey({ host: undefined, port: 5432, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "", port: 5432, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "[]", port: 5432, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: undefined, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 0, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 5432.5, database: "app", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 5432, database: undefined, version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 5432, database: "", version: "v" })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 5432, database: "app", version: undefined })).toBeUndefined();
    expect(maintenanceProbeCacheKey({ host: "h", port: 5432, database: "app", version: "" })).toBeUndefined();
  });
});

describe("MaintenanceProbeCache", () => {
  test("validates positive integer capacity", () => {
    expect(() => new MaintenanceProbeCache(0)).toThrow(RangeError);
    expect(() => new MaintenanceProbeCache(-1)).toThrow(RangeError);
    expect(() => new MaintenanceProbeCache(1.5)).toThrow(RangeError);
  });

  test("enforces 128-entry max capacity and LRU eviction with recency refresh on get and set", () => {
    expect(MAINTENANCE_PROBE_CACHE_MAX_ENTRIES).toBe(128);
    const cache = new MaintenanceProbeCache();

    for (let i = 0; i < 128; i++) {
      cache.set(`key-${i}`, FULL_CAPABILITIES);
    }
    expect(cache.size).toBe(128);

    // Refresh key-0 via get(), and refresh key-1 via set() update.
    expect(cache.get("key-0")).toEqual(FULL_CAPABILITIES);
    cache.set("key-1", ALL_FALSE_CAPABILITIES);
    expect(cache.size).toBe(128);

    // Insert key-128: key-2 must be evicted as the least recently used entry.
    cache.set("key-128", FULL_CAPABILITIES);
    expect(cache.size).toBe(128);
    expect(cache.get("key-0")).toEqual(FULL_CAPABILITIES);
    expect(cache.get("key-1")).toEqual(ALL_FALSE_CAPABILITIES);
    expect(cache.get("key-2")).toBeUndefined();
    expect(cache.get("key-128")).toEqual(FULL_CAPABILITIES);
  });

  test("distinguishes all-false measurements from undefined and isolates returned objects", () => {
    clearMaintenanceProbeCache();
    const key = maintenanceProbeCacheKey({
      host: "rw.example.test",
      port: 4566,
      database: "dev",
      version: "PostgreSQL 9.5-RisingWave",
    })!;

    expect(getCachedMaintenanceProbe(key)).toBeUndefined();
    setCachedMaintenanceProbe(key, ALL_FALSE_CAPABILITIES);

    const firstRead = getCachedMaintenanceProbe(key);
    expect(firstRead).toEqual(ALL_FALSE_CAPABILITIES);
    // Mutating caller copy must not corrupt cached state.
    if (firstRead?.vacuum) {
      (firstRead.vacuum as { perEntity: boolean }).perEntity = true;
    }
    expect(getCachedMaintenanceProbe(key)).toEqual(ALL_FALSE_CAPABILITIES);

    clearMaintenanceProbeCache();
    expect(getCachedMaintenanceProbe(key)).toBeUndefined();
  });
});
