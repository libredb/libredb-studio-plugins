/**
 * The client against an in-process gRPC server: what it sends, what bounds it, and that no key leaves it.
 *
 * Every scenario here is finite by its server: the largest one sends 24 MiB, so a missing bound fails an assertion and
 * never grows until something kills the run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readConnection } from "../../src/connection-options";
import { openClient } from "../../src/grpc-client";
import { openContext, TENANT_KEY } from "../helpers/connection";
import { handingEgress, loopbackEgress, throwingEgress } from "../helpers/egress";
import { type Answers, type FakeServer, NEVER, startFakeServer, status } from "../helpers/fake-server";

const TENANT = "52f14cd4-c6f1-4fbd-8f87-4025e1d49242";
const EUI = "0101010101010101";
const MIB = 1024 * 1024;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function connected(answers: Answers, opening: Parameters<typeof openContext>[0] = {}) {
  const server: FakeServer = await startFakeServer(answers);
  const options = readConnection(openContext({ ...opening, connection: { port: server.port, ...opening.connection } }));
  const client = openClient(options);
  cleanups.push(() => {
    client.close();
    server.stop();
  });
  return { server, client };
}

const within = (ms: number, signal = AbortSignal.timeout(20_000)) => ({ deadline: Date.now() + ms, signal });
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as Error & { code?: number },
  );
const entry = (body: string, id = "1-0") => ({ id, description: "up", body, properties: {}, time: null });

describe("a call", () => {
  test("sends the key as a bearer token and answers the message with the protos' field names", async () => {
    const { server, client } = await connected({ "TenantService.List": { total_count: 3, result: [] } });
    expect(await client.call("TenantService.List", { limit: 0 }, within(5_000))).toEqual({
      value: { total_count: 3, result: [] },
      dropped: [],
    });
    expect(server.received).toMatchObject([
      { method: "TenantService.List", request: { limit: 0 }, authorization: `Bearer ${TENANT_KEY}` },
    ]);
  });

  test("answers no device variable's value", async () => {
    const device = { dev_eui: EUI, variables: { api_token: "PLANTED", limit: "PLANTED" } };
    const { client } = await connected({ "DeviceService.Get": { device } });
    const { value } = await client.call("DeviceService.Get", { dev_eui: EUI }, within(5_000));
    expect(value.device?.variables).toEqual(["api_token", "limit"]);
    expect(JSON.stringify(value)).not.toContain("PLANTED");
  });

  test("is sent once: a refused stream is not sent again", async () => {
    const { server, client } = await connected({
      "TenantService.Get": () => {
        throw status(14, "try again");
      },
    });
    expect((await failure(client.call("TenantService.Get", { id: TENANT }, within(5_000)))).code).toBe(14);
    expect(server.received).toHaveLength(1);
  });

  test("a server that never answers ends at the deadline, with code 4", async () => {
    const { client } = await connected({ "TenantService.Get": NEVER });
    const started = Date.now();
    const error = await failure(client.call("TenantService.Get", { id: TENANT }, within(300)));
    expect(error.code).toBe(4);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("an answer past 8 MiB is refused with code 8, and one under it is read", async () => {
    const page = (bytes: number) => ({ result: [{ name: "x".repeat(bytes) }], total_count: 1 });
    const { server, client } = await connected({ "TenantService.List": page(9 * MIB) });
    expect((await failure(client.call("TenantService.List", {}, within(10_000)))).code).toBe(8);
    server.answer({ "TenantService.List": page(7 * MIB) });
    expect((await client.call("TenantService.List", {}, within(10_000))).value.total_count).toBe(1);
  });

  test("the caller's signal cancels it, before and after it is sent", async () => {
    const { server, client } = await connected({ "TenantService.Get": NEVER });
    const gone = await failure(client.call("TenantService.Get", {}, within(5_000, AbortSignal.abort())));
    expect(gone.message).toContain("before anything was sent");
    const caller = new AbortController();
    const pending = failure(client.call("TenantService.Get", {}, within(5_000, caller.signal)));
    while (server.received.length === 0) await Bun.sleep(5);
    caller.abort();
    expect((await pending).code).toBe(1);
  });
});

describe("a stream", () => {
  test("answers its entries in order, each body parsed and without its keys", async () => {
    const bodies = [
      '{"devAddr":"01020304","joinServerContext":{"appSKey":{"aesKey":"PLANTED"}}}',
      '{"phy_payload":{"payload":[{"UpdateUplinkListReq":{"root_wor_s_key":"PLANTED","slot":1}}]}}',
    ];
    const { client } = await connected({ "InternalService.StreamDeviceEvents": bodies.map((body) => entry(body)) });
    const stream = client.stream("InternalService.StreamDeviceEvents", { dev_eui: EUI }, within(5_000));
    expect(await stream.read()).toMatchObject({
      value: { id: "1-0", description: "up", body: { devAddr: "01020304" } },
      dropped: ["joinServerContext"],
    });
    expect(await stream.read()).toMatchObject({
      value: { body: { phy_payload: { payload: [{ UpdateUplinkListReq: { slot: 1 } }] } } },
      dropped: ["root_wor_s_key"],
    });
    stream.cancel();
    expect(await stream.read()).toBeUndefined();
  });

  test("cancelling it ends it on the server too", async () => {
    const { server, client } = await connected({ "InternalService.StreamDeviceFrames": [entry("{}")] });
    const stream = client.stream("InternalService.StreamDeviceFrames", { dev_eui: EUI }, within(5_000));
    await stream.read();
    expect(server.openStreams()).toBe(1);
    stream.cancel();
    const end = Date.now() + 3_000;
    while (server.openStreams() > 0 && Date.now() < end) await Bun.sleep(5);
    expect(server.openStreams()).toBe(0);
  });

  test("stops by itself past 8 MiB and says so", async () => {
    const body = JSON.stringify({ filler: "x".repeat(MIB) });
    const { client } = await connected({
      "InternalService.StreamGatewayFrames": Array.from({ length: 24 }, () => entry(body)),
    });
    const stream = client.stream("InternalService.StreamGatewayFrames", { gateway_id: EUI }, within(15_000));
    let read = 0;
    while ((await stream.read()) !== undefined) read++;
    expect(read).toBeLessThanOrEqual(8);
    expect(stream.truncated).toBe(true);
  });

  test("a stream with nothing to say ends at its deadline, with code 4", async () => {
    const { client } = await connected({ "InternalService.StreamDeviceEvents": NEVER });
    const stream = client.stream("InternalService.StreamDeviceEvents", { dev_eui: EUI }, within(300));
    expect((await failure(stream.read())).code).toBe(4);
  });

  test("a body that is no JSON leaves its entry with a null body, and the stream goes on", async () => {
    const { client } = await connected({
      "InternalService.StreamDeviceEvents": [entry("appSKey=PLANTED"), entry("null", "2-0")],
    });
    const stream = client.stream("InternalService.StreamDeviceEvents", { dev_eui: EUI }, within(5_000));
    const first = await stream.read();
    expect(first?.value).toMatchObject({ id: "1-0", body: null, unreadable: true });
    expect(JSON.stringify(first)).not.toContain("PLANTED");
    expect((await stream.read())?.value).toMatchObject({ id: "2-0", body: null, unreadable: false });
  });

  test("a body nested without end is refused in words of our own", async () => {
    const body = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    const { client } = await connected({ "InternalService.StreamDeviceEvents": [entry(body)] });
    const stream = client.stream("InternalService.StreamDeviceEvents", { dev_eui: EUI }, within(5_000));
    expect((await failure(stream.read())).message).toContain("deeper than 254 levels");
  });
});

describe("the address", () => {
  test("is dialled only as the call's egress service answers it", async () => {
    const egress = loopbackEgress();
    const { client } = await connected(
      { "TenantService.List": { total_count: 0 } },
      { socketEgress: egress, connection: { host: "lns.invalid", allowInsecureAuth: true } },
    );
    await client.call("TenantService.List", {}, within(5_000));
    expect(egress.resolved).toEqual(["lns.invalid"]);
  });

  test("the service's refusal is answered as the very object, and nothing reaches the server", async () => {
    const refusal = new Error("blocked by the egress rule");
    const { server, client } = await connected(
      {},
      { socketEgress: handingEgress(refusal), connection: { host: "localhost" } },
    );
    expect(await failure(client.call("TenantService.List", {}, within(5_000)))).toBe(refusal);
    expect(server.received).toEqual([]);
    const throwing = readConnection(openContext({ socketEgress: throwingEgress(refusal) }));
    expect(() => openClient(throwing)).toThrow(refusal);
  });
});
