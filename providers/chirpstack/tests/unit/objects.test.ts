import { describe, expect, test } from "bun:test";
import { ChirpstackFailure } from "../../src/errors";
import { countObjects, listContainers, listObjects } from "../../src/objects";
import { IDS } from "../helpers/captured";
import { ADMIN_KEY, TENANT_KEY } from "../helpers/connection";
import { captures } from "../helpers/reads";

const { tenant, otherTenant, application, otherApplication } = IDS;
const item = (index: number) => ({ dev_eui: index.toString(16).padStart(16, "0"), name: `d-${index}` });

/** A server holding `total` devices, answering the page asked for. */
const fleet = (total: number) => (request: Record<string, unknown>) => {
  const from = Number(request.offset);
  const count = Math.max(0, Math.min(Number(request.limit), total - from));
  return { total_count: total, result: Array.from({ length: count }, (_, index) => item(from + index)) };
};

describe("the containers", () => {
  test("a connection with a Tenant ID shows that tenant alone, by name", async () => {
    const { reads, server } = await captures();
    expect(await listContainers(reads, tenant, undefined)).toEqual([
      { path: [tenant], name: "Harbour", level: 0, kinds: ["gateway", "device_profile"] },
    ]);
    expect(server.received.map(({ method }) => method)).toEqual(["TenantService.Get"]);
  });

  test("an admin key without one shows every tenant", async () => {
    const { reads } = await captures(ADMIN_KEY);
    const containers = await listContainers(reads, undefined, undefined);
    expect(containers.map(({ name }) => name)).toEqual(["ChirpStack", "Harbour", "Orchard"]);
    expect(containers.map(({ path }) => path)).toContainEqual([otherTenant]);
  });

  test("a tenant holds its applications", async () => {
    const { reads } = await captures();
    expect(await listContainers(reads, tenant, [tenant])).toEqual([
      { path: [tenant, application], name: "cold-store", level: 1, kinds: ["device", "multicast_group"] },
      { path: [tenant, otherApplication], name: "metering", level: 1, kinds: ["device", "multicast_group"] },
    ]);
  });

  test("more than 5,000 are refused with the total, for a container carries no notice", async () => {
    const { reads, server } = await captures(ADMIN_KEY, { "TenantService.List": { total_count: 5_001, result: [] } });
    const refusal = await listContainers(reads, undefined, undefined).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ChirpstackFailure);
    expect((refusal as Error).message).toContain("5,001 tenants");
    expect(server.received).toHaveLength(1);
  });
});

describe("the objects", () => {
  test("each kind of a container is counted with the server's total, reading no row", async () => {
    const { reads, server } = await captures();
    expect(await countObjects(reads, [tenant])).toEqual({ gateway: { count: 2 }, device_profile: { count: 3 } });
    expect(await countObjects(reads, [tenant, application])).toEqual({
      device: { count: 3 },
      multicast_group: { count: 1 },
    });
    expect(server.received.every(({ request }) => request.limit === 0)).toBe(true);
  });

  test("a gateway and a device carry a status only where a reader has something to do", async () => {
    const { reads } = await captures();
    expect(await listObjects(reads, [tenant], "gateway")).toEqual([
      { path: [tenant, IDS.gateway], name: "mast-1", kind: "gateway" },
      { path: [tenant, IDS.silentGateway], name: "mast-2", kind: "gateway", status: "never seen" },
    ]);
    const devices = await listObjects(reads, [tenant, application], "device");
    expect(devices.map(({ name }) => name)).toEqual(["freezer-1", "freezer-2", "quiet-1"]);
    expect(devices[0]).not.toHaveProperty("status");
    expect(devices[1]?.status).toBe("never seen");
    const result = [{ gateway_id: IDS.gateway, name: "mast-1", state: "OFFLINE" }];
    const down = await captures(undefined, { "GatewayService.List": { result, total_count: 1 } });
    expect((await listObjects(down.reads, [tenant], "gateway"))[0]?.status).toBe("offline");
  });

  test("a profile shared by the server is told from the tenant's own, and a group has its own folder", async () => {
    const { reads } = await captures();
    expect((await listObjects(reads, [tenant], "device_profile")).map(({ name, path }) => [name, path[1]])).toEqual([
      ["abp-sensor", IDS.profile],
      ["otaa-sensor", expect.any(String)],
      ["shared-otaa (shared)", IDS.sharedProfile],
    ]);
    expect(await listObjects(reads, [tenant, application], "multicast_group")).toEqual([
      { path: [tenant, application, IDS.multicastGroup], name: "valves", kind: "multicast_group" },
    ]);
  });

  test("pages of 1,000 are read to the end, and no further than 5,000", async () => {
    const { reads, server } = await captures(undefined, { "DeviceService.List": fleet(2_300) });
    const listed = await listObjects(reads, [tenant, application], "device");
    expect(new Set(listed.map(({ path }) => path.at(-1))).size).toBe(2_300);
    expect(server.received.map(({ request }) => request.offset)).toEqual([0, 1_000, 2_000]);
    server.answer({ "DeviceService.List": fleet(6_000) });
    expect(await listObjects(reads, [tenant, application], "device")).toHaveLength(5_000);
    expect(await countObjects(reads, [tenant, application])).toMatchObject({
      device: { count: 5_000, sampledFrom: "the first 5,000 of 6,000; a list request in the editor reads the rest" },
    });
  });

  test("a page holds no more than was asked for, whatever the server sends", async () => {
    const result = Array.from({ length: 1_500 }, (_, index) => ({ dev_eui: index.toString(16).padStart(16, "0") }));
    const { reads } = await captures(undefined, { "DeviceService.List": { result, total_count: 1_000 } });
    expect(await listObjects(reads, [IDS.tenant, IDS.application], "device")).toHaveLength(1_000);
  });

  test("a label holds no API key, no control character and no text without end", async () => {
    const named = (name: string) => ({ gateway_id: IDS.gateway, name, state: 7 });
    const result = [named(`mast ${TENANT_KEY}`), named("mast\u0007\u202e1"), named("m".repeat(5_000))];
    const { reads } = await captures(undefined, { "GatewayService.List": { result, total_count: 3 } });
    const gateways = await listObjects(reads, [IDS.tenant], "gateway");
    expect(gateways[0]?.name).toContain("withheld");
    expect(gateways[1]?.name).toBe("mast\\u0007\\u202e1");
    expect(gateways[2]?.name).toBe(`${"m".repeat(200)}...`);
    expect(gateways[0]).not.toHaveProperty("status");
    const tenants = { "TenantService.Get": { tenant: { id: IDS.tenant, name: TENANT_KEY } } };
    const [container] = await listContainers((await captures(undefined, tenants)).reads, IDS.tenant, undefined);
    expect(container?.name).toContain("withheld");
  });

  test("a list that shrinks while it is read ends at the empty page", async () => {
    const { reads, server } = await captures(undefined, {
      "DeviceService.List": (request: Record<string, unknown>) =>
        Number(request.offset) === 0 ? fleet(2_000)(request) : { total_count: 2_000, result: [] },
    });
    expect(await listObjects(reads, [tenant, application], "device")).toHaveLength(1_000);
    expect(server.received).toHaveLength(2);
  });

  test("a kind its container does not hold, and a path of no container, are refused before any call", async () => {
    const { reads, server } = await captures();
    for (const [path, kind] of [
      [[tenant], "device"],
      [[tenant, application], "gateway"],
      [["Harbour"], "gateway"],
    ] as const)
      expect(await listObjects(reads, path, kind).catch((error: unknown) => error)).toBeInstanceOf(ChirpstackFailure);
    expect(server.received).toEqual([]);
  });
});
