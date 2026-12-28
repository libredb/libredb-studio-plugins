import { describe, expect, test } from "bun:test";
import { readHealth, readOverview } from "../../src/monitoring";
import { IDS } from "../helpers/captured";
import { ADMIN_KEY } from "../helpers/connection";
import { captures } from "../helpers/reads";

describe("health and overview", () => {
  test("health is one read the key may make, and measures nothing ChirpStack does not have", async () => {
    const { reads, server } = await captures();
    expect(await readHealth(reads, IDS.tenant)).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
    });
    expect(server.received.map(({ method }) => method)).toEqual(["TenantService.Get"]);
    const admin = await captures(ADMIN_KEY);
    await readHealth(admin.reads, undefined);
    expect(admin.server.received.map(({ method }) => method)).toEqual(["TenantService.List"]);
  });

  test("a tenant's overview counts its devices and gateways by state", async () => {
    const { reads } = await captures();
    const overview = await readOverview(reads, IDS.tenant);
    expect(overview.metrics?.map(({ id, value }) => [id, value])).toEqual([
      ["devices-active", 1],
      ["devices-inactive", 0],
      ["devices-never-seen", 2],
      ["gateways-online", 1],
      ["gateways-offline", 0],
      ["gateways-never-seen", 1],
    ]);
  });

  test("a server's overview counts its tenants", async () => {
    const { reads } = await captures(ADMIN_KEY);
    expect((await readOverview(reads, undefined)).metrics).toEqual([
      { id: "tenants", label: "Tenants", value: 3, unit: "count" },
    ]);
  });
});
