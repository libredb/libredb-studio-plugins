/** The closed table: the exact address and body of each request, and what none of them can hold. */
import { describe, expect, test } from "bun:test";
import { CONSUL_REQUESTS, type ConsulRequest, factsOf, READ_KEYS, targetOf } from "../../src/requests";

const LEFT = "?dc=dc2&stale=";
const KEY = 'a//b/../"\u00fc';
const QUOTED = String.raw`"a//b/../\"ü"`;
const LOOKED = `{"KV":{"Verb":"get-or-empty","Key":${QUOTED}}}`;

/** Every request, as it is sent to the datacenter `dc2` with whatever mark it can carry. */
const EACH: readonly (readonly [request: ConsulRequest, target: string, body?: string])[] = [
  [{ name: "version" }, "GET /v1/agent/version"],
  [{ name: "leader" }, "GET /v1/status/leader?dc=dc2"],
  [{ name: "peers" }, "GET /v1/status/peers?dc=dc2"],
  [{ name: "datacenters" }, "GET /v1/catalog/datacenters"],
  [{ name: "services", stale: true }, `GET /v1/catalog/services${LEFT}`],
  [{ name: "nodes", stale: true }, `GET /v1/catalog/nodes${LEFT}`],
  [{ name: "nodeServices", node: "a/../b", stale: true }, `GET /v1/catalog/node-services/a%2F..%2Fb${LEFT}`],
  [{ name: "healthService", service: "a b?c", stale: true }, `GET /v1/health/service/a%20b%3Fc${LEFT}`],
  [{ name: "healthChecks", service: "\u00fc", stale: true }, `GET /v1/health/checks/%C3%BC${LEFT}`],
  [{ name: "healthNode", node: "p%2Fq", stale: true }, `GET /v1/health/node/p%252Fq${LEFT}`],
  [{ name: "healthState", state: "critical", stale: true }, `GET /v1/health/state/critical${LEFT}`],
  [{ name: "usage" }, "GET /v1/operator/usage?dc=dc2"],
  [{ name: "autopilot" }, "GET /v1/operator/autopilot/health?dc=dc2"],
  [{ name: "names", prefix: "" }, "GET /v1/kv/?keys=&dc=dc2"],
  [
    { name: "names", prefix: "a b/c&d/", separator: "/", stale: true },
    "GET /v1/kv/a%20b/c%26d/?keys=&separator=%2F&dc=dc2&stale=",
  ],
  [{ name: "read", keys: [KEY], stale: true }, `PUT /v1/txn${LEFT}`, `[${LOOKED}]`],
  [
    { name: "read", keys: ["a", "b"] },
    "PUT /v1/txn?dc=dc2",
    '[{"KV":{"Verb":"get-or-empty","Key":"a"}},{"KV":{"Verb":"get-or-empty","Key":"b"}}]',
  ],
  [
    { name: "put", key: KEY, value: Buffer.from("hi"), flags: "18446744073709551615" },
    "PUT /v1/txn?dc=dc2",
    `[${LOOKED},{"KV":{"Verb":"set","Key":${QUOTED},"Value":"aGk=","Flags":18446744073709551615}}]`,
  ],
  [
    { name: "put", key: KEY, value: Buffer.alloc(0), flags: "0", index: "0" },
    "PUT /v1/txn?dc=dc2",
    `[${LOOKED},{"KV":{"Verb":"cas","Key":${QUOTED},"Value":"","Flags":0,"Index":0}}]`,
  ],
  [{ name: "delete", key: KEY }, "PUT /v1/txn?dc=dc2", `[${LOOKED},{"KV":{"Verb":"delete","Key":${QUOTED}}}]`],
  [
    { name: "delete", key: KEY, index: "7" },
    "PUT /v1/txn?dc=dc2",
    `[${LOOKED},{"KV":{"Verb":"delete-cas","Key":${QUOTED},"Index":7}}]`,
  ],
  [{ name: "deleteTree", prefix: KEY }, "PUT /v1/txn?dc=dc2", `[{"KV":{"Verb":"delete-tree","Key":${QUOTED}}}]`],
];

function sent(request: ConsulRequest, datacenter?: string) {
  const { path, query, body } = targetOf(request, datacenter);
  return { target: `${factsOf(request).method} ${path}${query === "" ? "" : `?${query}`}`, body };
}

describe("each request", () => {
  test.each(EACH.map(([request, target, body]) => [target, request, body] as const))("%s", (target, request, body) => {
    expect(sent(request, "dc2")).toEqual({ target, body });
    if (body !== undefined) expect(() => JSON.parse(body)).not.toThrow();
    expect(sent(request).target).not.toContain("dc=");
  });
});

test("the table is this list, and says of each whether it writes", () => {
  const writes = (of: boolean) =>
    Object.entries(CONSUL_REQUESTS).flatMap(([name, row]) => (row.writes === of ? [name] : []));
  expect(writes(true)).toEqual(["put", "delete", "deleteTree"]);
  expect(writes(false)).toEqual([
    "version",
    "leader",
    "peers",
    "datacenters",
    "services",
    "nodes",
    "nodeServices",
    "healthService",
    "healthChecks",
    "healthNode",
    "healthState",
    "usage",
    "autopilot",
    "names",
    "read",
  ]);
  expect([...new Set(EACH.map(([{ name }]): string => name))].sort()).toEqual(
    [...writes(true), ...writes(false)].sort(),
  );
  expect(Object.isFrozen(CONSUL_REQUESTS)).toBe(true);
  expect(Object.values(CONSUL_REQUESTS).every((row) => Object.isFrozen(row))).toBe(true);
});

describe("a read of keys", () => {
  test("holds one verb, whatever stands beside its keys", () => {
    const handed = { name: "read", keys: ["a"], verb: "delete", Verb: "set", value: Buffer.from("x"), index: "1" };
    expect(targetOf(handed as unknown as ConsulRequest, undefined).body).toBe(
      '[{"KV":{"Verb":"get-or-empty","Key":"a"}}]',
    );
    const odd = 'a","Verb":"delete';
    const [operation] = JSON.parse(targetOf({ name: "read", keys: [odd] }, undefined).body ?? "");
    expect(operation).toEqual({ KV: { Verb: "get-or-empty", Key: odd } });
  });

  test("takes 1 to 32 keys", () => {
    const keys = Array.from({ length: READ_KEYS + 1 }, (_, at) => `k${at}`);
    expect(JSON.parse(targetOf({ name: "read", keys: keys.slice(1) }, undefined).body ?? "")).toHaveLength(32);
    expect(() => targetOf({ name: "read", keys }, undefined)).toThrow("1 to 32 keys");
    expect(() => targetOf({ name: "read", keys: [] }, undefined)).toThrow("1 to 32 keys");
  });
});

test("a number is digits alone, so none can end its member", () => {
  const value = Buffer.alloc(0);
  for (const wrong of ["", "-1", "1.5", "1e3", '1,"Session":"s"', "1".repeat(21)]) {
    expect(() => targetOf({ name: "put", key: "a", value, flags: wrong }, undefined)).toThrow("in digits");
    expect(() => targetOf({ name: "delete", key: "a", index: wrong }, undefined)).toThrow("in digits");
  }
});

test("no request waits for a change, opens a session, or names a token or a namespace", () => {
  for (const [request] of EACH) {
    const { target, body = "" } = sent(request, "dc2");
    expect(target).not.toMatch(/[?&](?:index|wait|token|ns|partition|near|filter|cached|consistent|raw|recurse)=/);
    expect(body).not.toMatch(/"(?:Session|Namespace|Partition)"/);
    expect(target).not.toMatch(/\/v1\/(?:session|acl|agent\/(?!version)|event|snapshot|connect|config|query)/);
  }
});
