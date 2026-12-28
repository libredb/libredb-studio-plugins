/**
 * The served record against an in-process gRPC server that answers what ChirpStack 4.20.2 answered: opening with each
 * kind of key, every surface, the methods that reach the server, and the keys that never leave the package.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { CHIRPSTACK_READ_METHODS } from "../../src/methods";
import { IDS } from "../helpers/captured";
import { ADMIN_KEY, LOGIN_TOKEN, TENANT_KEY } from "../helpers/connection";
import { NEVER, status } from "../helpers/fake-server";
import { captureServer, countingRelay, openServed, refusalOf, type Served } from "../helpers/served";

const { tenant, otherTenant, application, device, gateway } = IDS;
const connection = (password: string, database: string | undefined) => ({ connection: { password, database } });

const READS: readonly object[] = [
  { read: "applications" },
  { read: "gateways" },
  { read: "deviceProfiles" },
  { read: "devices", application },
  { read: "multicastGroups", application },
  { read: "deviceMetrics", device },
  { read: "linkMetrics", device },
  { read: "gatewayMetrics", gateway },
  { read: "queue", device },
  { read: "deviceEvents", device, seconds: 1 },
  { read: "deviceFrames", device, seconds: 1 },
  { read: "gatewayFrames", gateway, seconds: 1 },
];
const OBJECTS: readonly (readonly [readonly string[], string])[] = [
  [[tenant, gateway], "gateway"],
  [[tenant, IDS.profile], "device_profile"],
  [[tenant, application, device], "device"],
  [[tenant, application, IDS.multicastGroup], "multicast_group"],
];

/** Everything a session shows: the tree, every source, every read, health and the overview. */
async function showAll(session: Served): Promise<unknown[]> {
  const shown: unknown[] = [await session.health(), await session.overview()];
  shown.push(
    await session.tree({ action: "containers" }),
    await session.tree({ action: "containers", parent: [tenant] }),
  );
  for (const container of [[tenant], [tenant, application]])
    shown.push(await session.tree({ action: "count", container }));
  for (const [path, kind] of OBJECTS) {
    shown.push(await session.tree({ action: "list", container: path.slice(0, -1), kind }));
    shown.push(await session.tree({ action: "describe", path, kind }));
    shown.push(await session.source(path, kind));
  }
  for (const read of READS) shown.push(await session.run(read));
  return shown;
}

describe("opening", () => {
  test("a tenant's key opens its tenant, with no caution", async () => {
    const server = await captureServer();
    expect((await openServed(server)).cautions).toEqual([]);
    expect(server.received.map(({ method }) => method)).toEqual(["TenantService.Get", "TenantService.List"]);
  });

  test("a tenant's key without its Tenant ID, or with another's, is refused by what to change", async () => {
    const server = await captureServer();
    const without = await refusalOf(openServed(server, connection(TENANT_KEY, undefined)));
    expect(without.kind).toBe("authentication");
    expect(without.message).toContain("Tenant ID");
    const other = await refusalOf(openServed(server, connection(TENANT_KEY, otherTenant)));
    expect(other.kind).toBe("authentication");
  });

  test("an admin key opens with a tenant and without one, and is cautioned", async () => {
    const server = await captureServer();
    expect((await openServed(server, connection(ADMIN_KEY, tenant))).cautions).toEqual(["admin-key"]);
    const whole = await openServed(server, connection(ADMIN_KEY, undefined));
    expect(whole.cautions).toEqual(["admin-key"]);
    const { containers } = await whole.tree({ action: "containers" });
    expect(containers.map(({ name }) => name)).toContain("Orchard");
    expect((await whole.run({ read: "tenants" })).rows).toHaveLength(containers.length);
  });

  test("a user's login token is cautioned as one", async () => {
    const server = await captureServer();
    expect((await openServed(server, connection(LOGIN_TOKEN, tenant))).cautions).toEqual(["session-token"]);
  });

  test("a key the server does not know is refused", async () => {
    const server = await captureServer();
    expect((await refusalOf(openServed(server, connection("not-a-key", tenant)))).kind).toBe("authentication");
  });

  test("any failure of the key check but code 16 fails the open, and is never read as a tenant's key", async () => {
    for (const [code, kind] of [
      [13, "query"],
      [14, "connection"],
      [4, "timeout"],
      [12, "connection"],
    ] as const) {
      const server = await captureServer({
        "TenantService.List": () => {
          throw status(code, "no");
        },
      });
      expect({ code, kind: (await refusalOf(openServed(server))).kind }).toEqual({ code, kind });
    }
  });

  test("a server that never answers fails the open at its deadline", async () => {
    const server = await captureServer({ "TenantService.Get": NEVER });
    expect((await refusalOf(openServed(server, { timeoutMs: 400 }))).kind).toBe("timeout");
  });

  test("closing a session ends its window", async () => {
    const server = await captureServer();
    const session = await openServed(server);
    const window = refusalOf(session.run({ read: "deviceEvents", device: IDS.quietDevice, seconds: 20 }));
    while (server.openStreams() === 0) await Bun.sleep(5);
    await session.close();
    expect((await window).kind).toBe("cancelled");
  });

  test("closing a session cancels a read that is still waiting", async () => {
    const server = await captureServer({ "DeviceService.GetQueue": NEVER });
    const session = await openServed(server);
    const read = refusalOf(session.run({ read: "queue", device }));
    while (!server.received.some(({ method }) => method === "DeviceService.GetQueue")) await Bun.sleep(5);
    await session.close();
    const waited = Bun.sleep(3_000).then(() => ({ kind: "still waiting" }));
    expect((await Promise.race([read, waited])).kind).toBe("cancelled");
  });

  test("a refused open leaves no connection behind", async () => {
    const server = await captureServer();
    const relay = await countingRelay(server.port);
    const refused = await refusalOf(openServed(relay, connection("unknown", tenant)));
    expect(refused.kind).toBe("authentication");
    expect(relay.accepted()).toBe(1);
    const end = Date.now() + 3_000;
    while (relay.open() > 0 && Date.now() < end) await Bun.sleep(5);
    expect(relay.open()).toBe(0);
  });
});

describe("what reaches the server", () => {
  test("is a method of the table alone, whatever is opened, browsed or read", async () => {
    const server = await captureServer();
    await showAll(await openServed(server));
    const table = Object.entries(CHIRPSTACK_READ_METHODS).flatMap(([service, methods]) =>
      methods.map((method) => `${service}.${method}`),
    );
    const called = new Set(server.received.map(({ method }) => method));
    expect([...called].filter((method) => !table.includes(method))).toEqual([]);
    // Everything of the table is there because something reads it.
    expect(table.filter((method) => !called.has(method))).toEqual([]);
  });

  test("is nothing for a request that is no read, a path of no object or another tenant's path", async () => {
    const server = await captureServer();
    const session = await openServed(server);
    const before = server.received.length;
    expect((await refusalOf(session.run('{"read": "deviceEvents"}'))).kind).toBe("refused-before-send");
    expect((await refusalOf(session.run("DELETE FROM device"))).kind).toBe("refused-before-send");
    expect((await refusalOf(session.source([tenant, "mast-1"], "gateway"))).kind).toBe("query");
    const elsewhere = await refusalOf(session.tree({ action: "count", container: [otherTenant] }));
    expect(elsewhere.message).toContain("Tenant ID");
    expect((await refusalOf(session.source([otherTenant, gateway], "gateway"))).kind).toBe("query");
    expect(server.received).toHaveLength(before);
  });

  test("an identifier typed in upper case finds what its lower case finds", async () => {
    const server = await captureServer();
    const session = await openServed(server, connection(TENANT_KEY, tenant.toUpperCase()));
    await session.run({ read: "devices", application: application.toUpperCase() });
    expect(server.received.at(-1)?.request.application_id).toBe(application);
  });
});

describe("keys", () => {
  /** Values a real server never sends in these answers, or sends only to this extent, each planted as a key. */
  const planted = (name: string) => `PLANTED-${name}`;
  const stream = (body: object) => [{ id: "1-0", description: "up", body: JSON.stringify(body), properties: {} }];
  const KEYED = {
    devAddr: "01020304",
    joinServerContext: {
      sessionKeyId: planted("session"),
      appSKey: { aesKey: planted("aes"), kekLabel: planted("kek") },
    },
    phy_payload: { payload: { frm_payload: [{ McGroupSetupReq: { mc_key_encrypted: planted("mc"), slot: 1 } }] } },
    list: [{ nwk_s_enc_key: planted("nwk"), Authorization: planted("auth") }],
  };

  test("no key a server answers is on any surface, and the console names what it left out", async () => {
    const server = await captureServer({
      "DeviceService.Get": {
        device: { dev_eui: device, name: "freezer-1", variables: { door_code: planted("variable") } },
      },
      "InternalService.StreamDeviceEvents": stream(KEYED),
      "InternalService.StreamDeviceFrames": stream(KEYED),
      "InternalService.StreamGatewayFrames": stream(KEYED),
    });
    const session = await openServed(server);
    const shown = JSON.stringify(await showAll(session));
    expect(shown).toContain("freezer-1");
    expect(shown).not.toContain("PLANTED");
    const { warnings } = await session.run({ read: "deviceEvents", device, seconds: 1 });
    expect(warnings).toContain(
      "Fields that carry keys were left out: Authorization, joinServerContext, mc_key_encrypted, nwk_s_enc_key.",
    );
  });

  test("no warning and no label repeats the API key a server put into a name", async () => {
    const server = await captureServer({
      "InternalService.StreamDeviceEvents": stream({ [`${TENANT_KEY}_key`]: 1, fPort: 2 }),
      "GatewayService.List": { total_count: 1, result: [{ gateway_id: gateway, name: TENANT_KEY, state: "ONLINE" }] },
    });
    const session = await openServed(server);
    const { warnings } = await session.run({ read: "deviceEvents", device, seconds: 1 });
    const { objects } = await session.tree({ action: "list", container: [tenant], kind: "gateway" });
    expect(warnings.join()).toContain("left out");
    expect(objects).toHaveLength(1);
    expect(JSON.stringify([warnings, objects])).not.toContain(TENANT_KEY.slice(0, 40));
  });

  test("no error text repeats the API key, however the server encodes it", async () => {
    for (const echoed of [
      TENANT_KEY,
      `Bearer ${TENANT_KEY}`,
      encodeURIComponent(TENANT_KEY),
      Buffer.from(TENANT_KEY).toString("base64"),
    ]) {
      const server = await captureServer({
        "ApplicationService.List": () => {
          throw status(13, `cannot read ${echoed}`);
        },
      });
      const session = await openServed(server);
      const { message } = await refusalOf(session.run({ read: "applications" }));
      expect(message).not.toContain(echoed);
      expect(message).not.toContain(TENANT_KEY.slice(0, 40));
    }
  });
});

describe("the console", () => {
  test("a run is cancelled by its id, and an unknown id cancels nothing", async () => {
    const server = await captureServer();
    const session = await openServed(server);
    const run = refusalOf(session.run({ read: "deviceEvents", device, seconds: 20 }, "run-1"));
    while (server.openStreams() === 0) await Bun.sleep(5);
    expect(await session.cancel("run-2")).toBe(false);
    expect((await refusalOf(session.run({ read: "gateways" }, "run-1"))).kind).toBe("refused-before-send");
    expect(await session.cancel("run-1")).toBe(true);
    expect((await run).kind).toBe("cancelled");
    expect(await session.cancel("run-1")).toBe(false);
  });

  test("an object the key may not read is told apart from no object only where ChirpStack does", async () => {
    const server = await captureServer();
    const refused = (session: Served) => refusalOf(session.source([tenant, application, IDS.unknownDevice], "device"));
    expect((await refused(await openServed(server))).kind).toBe("permission");
    expect((await refused(await openServed(server, connection(ADMIN_KEY, tenant)))).kind).toBe("query");
  });
});

describe("a deeply nested body", () => {
  const nested = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;
  const reading = async (levels: number) => {
    const entry = { id: "1-0", description: "up", body: nested(levels), properties: {} };
    const session = await openServed(await captureServer({ "InternalService.StreamDeviceEvents": [entry] }));
    return session.run({ read: "deviceEvents", device, limit: 1 });
  };

  test("is shown up to the depth the host's value codec takes, from the row and from the whole batch", async () => {
    const { rows } = await reading(253);
    expect(JSON.stringify(rows[0]?.body)).toBe(nested(253));
    expect(() => encodedRowBytes([rows[0]?.body])).not.toThrow();
  });

  test("ends one level further in the package's words, not the codec's", async () => {
    const refusal = await refusalOf(reading(254));
    expect(refusal.kind).toBe("query");
    expect(refusal.message).toContain("ChirpStack sent a value nested deeper than 254 levels");
  });
});
