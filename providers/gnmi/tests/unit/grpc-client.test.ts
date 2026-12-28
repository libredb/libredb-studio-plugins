/** What the client puts on the wire, what it reads back, and where it stops. */
import { afterEach, describe, expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { CallFailure } from "../../src/error-table";
import { createGnmiClient, type GnmiClient } from "../../src/grpc-client";
import { type Path, requestPath } from "../../src/paths";
import {
  elems,
  jsonIetf,
  type Notification,
  type OnceMessage,
  type Script,
  startTarget,
  Status,
  stopTargets,
  type Update,
  SYNC,
} from "../helpers/fake-target";
import { openContext, rejection } from "../helpers/served";

const clients: GnmiClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  stopTargets();
});

async function clientOn(script: Script, fields: Record<string, unknown> = {}) {
  const target = await startTarget(script);
  const connection = { host: "127.0.0.1", port: target.port, user: "reader", password: "pw", ...fields };
  const client = createGnmiClient(readConnectionOptions(openContext(connection)));
  clients.push(client);
  return { client, target };
}

const time = (ms = 5_000, signal = AbortSignal.timeout(ms)) => ({ deadline: Date.now() + ms, signal });
const PATH: Path = [
  { name: "interfaces", key: {} },
  { name: "interface", key: { name: "Ethernet1/0" } },
];
const READ = { paths: [PATH], origin: "openconfig", encoding: "JSON_IETF" as const };
const GET = { ...READ, type: "ALL" as const };

const oneLeaf = (value: object, path = elems("a", "b")): Notification[] => [
  { timestamp: "7", update: [{ path, val: value }] },
];

async function failure(promise: Promise<unknown>): Promise<CallFailure> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CallFailure);
  return error as CallFailure;
}

describe("a Get", () => {
  test("sends the path as elements, the depth as its extension and the credential as metadata", async () => {
    const { client, target } = await clientOn({ get: () => [] }, { prefixTarget: "leaf1" });
    await client.get({ ...GET, type: "STATE", depth: 2 }, time());
    const [{ call, metadata, request } = { call: "", metadata: {}, request: {} }] = target.received;
    expect(call).toBe("Get");
    expect(metadata).toEqual({ username: "reader", password: "pw" });
    expect(request.path[0].origin).toBe("openconfig");
    expect(request.path[0].elem).toEqual([
      { name: "interfaces", key: {} },
      { name: "interface", key: { name: "Ethernet1/0" } },
    ]);
    expect(request.type).toBe("STATE");
    expect(request.encoding).toBe("JSON_IETF");
    expect(request.prefix.target).toBe("leaf1");
    expect(request.extension).toEqual([{ depth: { level: 2 }, ext: "depth" }]);
  });

  test("names no depth, no target and no credential that was not given", async () => {
    const { client, target } = await clientOn({ get: () => [] }, { user: "", password: "" });
    await client.get(GET, time());
    expect(target.received[0]?.request).toMatchObject({ extension: [], prefix: null });
    expect(target.received[0]?.metadata).toEqual({});
  });

  test("answers each update with its prefix, its value and its time", async () => {
    const { client } = await clientOn({
      get: () => [
        {
          timestamp: "1700000000000000001",
          prefix: elems("interfaces"),
          update: [{ path: elems(["interface", { name: "e1" }], "mtu"), val: { uint_val: "18446744073709551615" } }],
        },
        ...oneLeaf(jsonIetf({ x: 1 })),
      ],
    });
    const answer = await client.get(GET, time());
    expect(answer.updates.map(({ path, timestamp }) => [requestPath(path), timestamp])).toEqual([
      ["/interfaces/interface[name=e1]/mtu", "1700000000000000001"],
      ["/a/b", "7"],
    ]);
    expect(JSON.stringify(answer.updates[0]?.value)).toBe('{"type":"uint","json":18446744073709551615}');
    expect(answer).toMatchObject({ synced: true, withheld: { values: 0, containers: 0 } });
  });

  test("the path form of gNMI 0.3 and an update with no value are named, not guessed", async () => {
    const { client } = await clientOn({
      get: ({ request }) =>
        request.type === "CONFIG"
          ? [{ update: [{ path: { element: ["a", "b"] } as object, val: jsonIetf(1) }] }]
          : [{ update: [{ path: elems("a"), val: null }] }],
    });
    expect((await failure(client.get({ ...GET, type: "CONFIG" }, time()))).facts.problem).toContain("version 0.4.0");
    expect((await failure(client.get(GET, time()))).facts.problem).toContain("no value");
  });
});

describe("a Subscribe", () => {
  test("is always ONCE, for a read and for the check", async () => {
    const { client, target } = await clientOn({});
    await client.once(READ, time());
    await client.check("with-credential", "JSON_IETF", time());
    const [read, check] = target.received.map(({ request }) => request.subscribe);
    expect(read).toMatchObject({ mode: "ONCE", updates_only: false, encoding: "JSON_IETF" });
    expect(read.subscription[0].path.elem[1].key).toEqual({ name: "Ethernet1/0" });
    expect(check).toMatchObject({ mode: "ONCE", updates_only: true });
    expect(check.subscription[0].path.elem).toEqual([]);
  });

  test("the check can go without the credential, and then sends neither name nor password", async () => {
    const { client, target } = await clientOn({});
    await client.check("without-credential", "JSON_IETF", time());
    expect(target.received[0]?.metadata).toEqual({});
  });

  test("says whether the target called its answer complete", async () => {
    const update: OnceMessage = { update: oneLeaf({ string_val: "v" })[0] as Notification };
    const { client } = await clientOn({
      once: ({ request }) => (request.subscribe.encoding === "JSON" ? [update] : [update, SYNC]),
    });
    expect(await client.once(READ, time())).toMatchObject({ synced: true, updates: [{ timestamp: "7" }] });
    expect(await client.once({ ...READ, encoding: "JSON" }, time())).toMatchObject({ synced: false });
  });

  test("a target that would go on sending is told to stop, after the check and after a read", async () => {
    const { client, target } = await clientOn({
      once: () => [{ update: oneLeaf({ string_val: "v" })[0] as Notification }, SYNC, "hold"],
    });
    await client.check("with-credential", "JSON_IETF", time());
    await client.once(READ, time());
    // The cancel reaches the target a moment after the client's call, and well before the deadline would end it.
    const until = Date.now() + 2_000;
    // oxlint-disable-next-line no-await-in-loop -- waiting is all this loop does.
    while (target.cancelled() < 2 && Date.now() < until) await Bun.sleep(5);
    expect(target.cancelled()).toBe(2);
  });

  test("a target that never says it is complete and never ends meets the deadline", async () => {
    const { client } = await clientOn({ once: () => ["hold"] });
    // The caller's own signal stays quiet, so the call's deadline alone ends it.
    const quiet = new AbortController().signal;
    expect((await failure(client.once(READ, time(300, quiet)))).category).toBe("deadline");
  });
});

describe("values that stay in the client", () => {
  const secrets = {
    get: (): Notification[] => [
      {
        update: [
          { path: elems("user", "password"), val: { string_val: "leak-1" } },
          { path: elems("user", "shared-secret", "inner"), val: { string_val: "leak-2" } },
          { path: elems(["user", { password: "leak-3" }], "name"), val: { string_val: "x" } },
          { path: elems("running-config"), val: { ascii_val: "secret leak-4" } },
          {
            path: elems("aaa"),
            val: jsonIetf({ "m:auth-password": "leak-5", deep: [{ "wpa2-psk": { v: "leak-6" } }], ok: 1 }),
          },
        ],
      },
    ],
  };

  test("a withheld node is named without its value, and one whose path holds a secret is not named", async () => {
    const { client } = await clientOn(secrets);
    const answer = await client.get(GET, time());
    expect(JSON.stringify(answer)).not.toContain("leak-");
    expect(answer.updates.map(({ path, value }) => [requestPath(path), value !== undefined])).toEqual([
      ["/user/password", false],
      ["/user/shared-secret/inner", false],
      ["/", false],
      ["/running-config", false],
      ["/aaa", true],
    ]);
    expect(answer.updates.map(({ unnamed }) => unnamed === true).indexOf(true)).toBe(2);
    expect(answer.updates[4]?.withheldMembers).toEqual(["m:auth-password"]);
    expect(answer.withheld).toEqual({ values: 6, containers: 1 });
  });
});

test("a prefix is counted again for every update under it, its keys too", async () => {
  const keys = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`k${index}`, "v"]));
  const under = (updates: number): Script => ({
    get: () => [
      {
        prefix: { elem: [{ name: "a", key: keys }] },
        update: Array.from({ length: updates }, () => ({ path: elems("b"), val: { string_val: "v" } })),
      },
    ],
  });
  expect((await (await clientOn(under(2_000))).client.get(GET, time())).updates).toHaveLength(2_000);
  const { client } = await clientOn(under(2_600));
  expect((await failure(client.get(GET, time()))).category).toBe("receive-cap");
});

test("a leaf that repeats its list entry's key called key is shown", async () => {
  const leaf = (value: string): Update => ({
    path: elems(["entry", { key: "7" }], "config", "key"),
    val: { string_val: value },
  });
  const { client } = await clientOn({
    once: () => [{ update: { update: [leaf("7"), leaf("leak")] } as Notification }, SYNC],
  });
  const answer = await client.once(READ, time());
  expect(answer.updates.map(({ value }) => value?.json)).toEqual(["7", undefined]);
  expect(answer.withheld).toEqual({ values: 1, containers: 0 });
});

test("a leaf called key is withheld, and a list of keys is not", async () => {
  const text = (name: string): Update => ({ path: elems("usm", name), val: { string_val: "leak" } });
  const list: Update = { path: elems("keys", "key"), val: jsonIetf([{ "key-id": "1" }]) };
  const { client } = await clientOn({ get: () => [{ update: [text("key"), list] }] });
  const answer = await client.get(GET, time());
  expect(answer.updates.map(({ value }) => value !== undefined)).toEqual([false, true]);
  expect(answer.withheld).toEqual({ values: 1, containers: 0 });
});

describe("failures", () => {
  test.each([
    [3, "invalid-argument"],
    [5, "not-found"],
    [7, "permission-denied"],
    [8, "target-limit"],
    [12, "unimplemented"],
    [13, "other"],
    [14, "unavailable"],
    [16, "unauthenticated"],
  ])("status %i is %s, with the target's words", async (code, category) => {
    const { client } = await clientOn({
      get: () => new Status(code, "because\nof this"),
      once: () => [new Status(code, "x")],
    });
    const failed = await failure(client.get(GET, time()));
    expect(failed.category).toBe(category as CallFailure["category"]);
    expect(failed.facts.said).toBe("because of this");
    expect((await failure(client.once(READ, time()))).category).toBe(category as CallFailure["category"]);
  });

  test("a target that echoes the password is not quoted", async () => {
    const { client } = await clientOn(
      { get: () => new Status(16, "bad login reader/hunter-22") },
      { password: "hunter-22" },
    );
    const failed = await failure(client.get(GET, time()));
    expect(failed.facts.said).toContain("withheld");
    expect(failed.facts.said).not.toContain("hunter");
  });

  test("the caller's stop is a cancel, before the call and during it", async () => {
    const { client, target } = await clientOn({ once: () => ["hold"] });
    expect((await failure(client.get(GET, time(5_000, AbortSignal.abort())))).category).toBe("cancelled");
    expect(target.received).toEqual([]);
    const stop = new AbortController();
    const running = failure(client.once(READ, time(5_000, stop.signal)));
    setTimeout(() => stop.abort(), 50);
    expect((await running).category).toBe("cancelled");
  });

  test("nothing listening is refused, and a closed client says so", async () => {
    const { client, target } = await clientOn({});
    target.stop();
    expect((await failure(client.capabilities(time()))).category).toBe("refused");
    client.close();
    expect((await failure(client.capabilities(time()))).category).toBe("closed");
  });
});
