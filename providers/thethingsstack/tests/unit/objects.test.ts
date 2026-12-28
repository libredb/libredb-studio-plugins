/** The tree: which containers a key has, what is counted and listed in each, and what a refused read leaves visible. */
import { afterEach, describe, expect, test } from "bun:test";
import { countObjects, listContainers, listObjects } from "../../src/objects";
import type { KeyOwner } from "../helpers/captures";
import { capturedBody, pagedList } from "../helpers/captures";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

async function under(owner: KeyOwner, changed: Record<string, Handler> = {}, rights?: readonly string[]) {
  const surface = await surfaceFor(owner, changed, rights);
  opened.push(surface);
  return surface;
}

const GATEWAYS = { path: ["Gateways"], name: "Gateways", level: 0, kinds: ["gateway"] };
const application = (id: string) => ({ path: [id], name: id, level: 0, kinds: ["device"] });

describe("containers", () => {
  test("an application's key has its application, and a gateway's key the Gateways container, with no request", async () => {
    const app = await under("application");
    expect(await listContainers(app.surface)).toEqual([application("app1")]);
    const gateway = await under("gateway");
    expect(await listContainers(gateway.surface)).toEqual([GATEWAYS]);
    expect([...asked(app.server), ...asked(gateway.server)]).toEqual([]);
  });

  test("an organization's and a user's key have what they list, then Gateways", async () => {
    for (const owner of ["organization", "user"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
      const { server, surface } = await under(owner);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await listContainers(surface)).toEqual([application("app1"), GATEWAYS]);
      expect(asked(server)).toEqual(["/applications?1000@1"]);
    }
  });

  test("a key without the right to list applications still has Gateways", async () => {
    const { server, surface } = await under("organization", {}, ["RIGHT_ORGANIZATION_GATEWAYS_LIST"]);
    expect(await listContainers(surface)).toEqual([GATEWAYS]);
    expect(asked(server)).toEqual([]);
  });

  test("at most 5,000 applications are listed", async () => {
    const many = Array.from({ length: 5_200 }, (_value, at) => ({ ids: { application_id: `app-${at}` } }));
    const { surface } = await under("user", { "/applications": pagedList("applications", many) });
    expect(await listContainers(surface)).toHaveLength(5_001);
  });
});

describe("counts", () => {
  test("a count is the total of a one-row list", async () => {
    const { server, surface } = await under("organization");
    expect(await countObjects(surface, ["app1"])).toEqual({ device: { count: 6 } });
    expect(await countObjects(surface, ["Gateways"])).toEqual({ gateway: { count: 3 } });
    expect(asked(server)).toEqual(["/applications/app1/devices?1@1", "/gateways?1@1"]);
  });

  test("a gateway's key counts its own gateway without a request", async () => {
    const { server, surface } = await under("gateway");
    expect(await countObjects(surface, ["Gateways"])).toEqual({ gateway: { count: 1 } });
    expect(asked(server)).toEqual([]);
  });

  test("an empty application counts none", async () => {
    const { surface } = await under("application", { "/applications/app1/devices": { body: {} } });
    expect(await countObjects(surface, ["app1"])).toEqual({ device: { count: 0 } });
  });

  test("a count past the tree's bound says how many there are", async () => {
    const devices = { headers: { "x-total-count": "7000" }, body: { end_devices: [{}] } };
    const { surface } = await under("application", { "/applications/app1/devices": devices });
    expect(await countObjects(surface, ["app1"])).toEqual({
      device: { count: 5_000, sampledFrom: "the first 5,000 of 7,000; the others are read with a read request" },
    });
  });

  test("a refused count says which right is missing and does not fail the tree", async () => {
    const refused = errorAnswer(403, "pkg/auth/rights:insufficient_application_rights", {
      missing: ["RIGHT_APPLICATION_DEVICES_READ"],
    });
    const { surface } = await under("application", { "/applications/app1/devices": refused });
    const { device } = await countObjects(surface, ["app1"]);
    expect((device as { unavailable: string }).unavailable).toContain("It lacks RIGHT_APPLICATION_DEVICES_READ.");
  });

  test("rows without a total are no count, and another failure is one", async () => {
    const untold = await under("application", { "/applications/app1/devices": { body: { end_devices: [{}] } } });
    expect(await countObjects(untold.surface, ["app1"])).toEqual({
      device: { unavailable: "The server did not state a total." },
    });
    const failed = await under("application", { "/applications/app1/devices": { status: 503, body: {} } });
    await expect(countObjects(failed.surface, ["app1"])).rejects.toThrow("HTTP 503");
  });
});

describe("objects", () => {
  test("a list asks for no more than the tree shows, so long records do not fill its pages", async () => {
    const { surface, server } = await under("organization");
    await listContainers(surface);
    await listObjects(surface, ["app1"], "device");
    await listObjects(surface, ["Gateways"], "gateway");
    expect(server.requests.map(({ params }) => params.get("field_mask"))).toEqual([
      "name",
      "last_seen_at,activated_at",
      "name",
    ]);
  });

  test("a device is named by its id and says when it was never seen", async () => {
    const { surface } = await under("application");
    const devices = await listObjects(surface, ["app1"], "device");
    expect(devices).toHaveLength(6);
    expect(devices[5]).toEqual({ path: ["app1", "otaa-1"], name: "otaa-1", kind: "device" });
    expect(devices[1]).toEqual({ path: ["app1", "abp-3"], name: "abp-3", kind: "device", status: "never seen" });
  });

  test("a device that was heard a moment ago is not marked, though the Identity Server has no time of it yet", async () => {
    const { end_devices: captured } = capturedBody("/applications/app1/devices") as {
      end_devices: Record<string, unknown>[];
    };
    expect(captured[0]).toMatchObject({ ids: { device_id: "abp-2" }, activated_at: expect.any(String) });
    expect(captured[0]?.last_seen_at).toBeUndefined();
    const { surface } = await under("application");
    const [heard] = await listObjects(surface, ["app1"], "device");
    expect(heard).toEqual({ path: ["app1", "abp-2"], name: "abp-2", kind: "device" });
  });

  test("the gateways are listed, and a gateway's key has its own", async () => {
    const { surface } = await under("organization");
    expect(await listObjects(surface, ["Gateways"], "gateway")).toEqual([
      { path: ["Gateways", "gw-gone"], name: "gw-gone", kind: "gateway" },
      { path: ["Gateways", "gw-never"], name: "gw-never", kind: "gateway" },
      { path: ["Gateways", "gw1"], name: "gw1", kind: "gateway" },
    ]);
    const own = await under("gateway");
    expect(await listObjects(own.surface, ["Gateways"], "gateway")).toEqual([
      { path: ["Gateways", "gw1"], name: "gw1", kind: "gateway" },
    ]);
    expect(asked(own.server)).toEqual([]);
  });

  test("a kind the container does not hold has no objects", async () => {
    const { server, surface } = await under("organization");
    expect(await listObjects(surface, ["app1"], "gateway")).toEqual([]);
    expect(asked(server)).toEqual([]);
  });

  test("a record whose id is no id is refused rather than made into a path", async () => {
    const { surface } = await under("application", {
      "/applications/app1/devices": { body: { end_devices: [{ ids: { device_id: "../x" } }] } },
    });
    await expect(listObjects(surface, ["app1"], "device")).rejects.toThrow("not as The Things Stack");
  });

  test("a path outside the tree is refused before a request", async () => {
    const { server, surface } = await under("organization");
    await expect(countObjects(surface, ["app1", "x"])).rejects.toThrow("Nothing was sent.");
    await expect(listObjects(surface, ["App/1"], "device")).rejects.toThrow("Nothing was sent.");
    expect(asked(server)).toEqual([]);
  });
});
