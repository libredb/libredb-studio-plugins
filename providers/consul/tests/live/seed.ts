/** What the live check plants on a server: every kind of value and name, services with checks, and tokens. */
import { randomUUID } from "node:crypto";
import type { Agent } from "./agent";

/** How many keys the level `many/` has. */
export const MANY = 2_500;
/** How many values of 370,000 bytes stand under `big/`. */
export const BIG = 90;
export const nameOf = (at: number): string => String(at).padStart(6, "0");
export const TEXT = "grüße, 世界";
/** The keys no address could name as they are, each with its own name as its value. */
export const ODD = ["odd/a//b", "odd/a/./b", "odd/a/b", "odd/a%2Fb", "odd/a b", "odd/n\nl", "odd/q?x#y"];

export interface Tokens {
  /** May read `app/` without `app/secret/`, the service `web` and the nodes of the check. */
  readonly part: string;
  /** May read everything. */
  readonly reader: string;
  /** May write `app/` and `work/`, without `app/secret/`. */
  readonly writer: string;
  /** May do nothing. */
  readonly none: string;
}

const RULES = {
  none: 'key_prefix "none/" { policy = "deny" }',
  part: 'key_prefix "app/" { policy = "read" } key_prefix "app/secret/" { policy = "deny" } service "web" { policy = "read" } node_prefix "n" { policy = "read" }',
  reader:
    'key_prefix "" { policy = "read" } service_prefix "" { policy = "read" } node_prefix "" { policy = "read" } operator = "read"',
  writer:
    'key_prefix "app/" { policy = "write" } key_prefix "work/" { policy = "write" } key_prefix "app/secret/" { policy = "deny" }',
} as const satisfies Record<keyof Tokens, string>;

function* range(count: number): Generator<number> {
  for (let at = 0; at < count; at += 1) yield at;
}

async function services(agent: Agent): Promise<void> {
  const register = (node: string, address: string, more: object) =>
    agent.json("PUT", "/v1/catalog/register", { Node: node, Address: address, ...more });
  await register("n1", "10.1.1.1", {
    Service: {
      ...{ ID: "web1", Service: "web", Port: 80, Tags: ["t1", "a,b"], Meta: { version: "2" }, Address: "10.9.9.9" },
      Weights: { Passing: 3, Warning: 1 },
    },
    Checks: [
      { CheckID: "serfHealth", Name: "Serf Health Status", Status: "passing", Output: "Agent alive" },
      { CheckID: "c1", Name: "http", ServiceID: "web1", Status: "warning", Output: "line 1\nline 2", Notes: "a note" },
    ],
  });
  await register("n1", "10.1.1.1", {
    Service: {
      ...{ Kind: "connect-proxy", ID: "web-proxy", Service: "web-sidecar-proxy", Port: 21_000 },
      Proxy: { DestinationServiceName: "web", Config: { some_setting: "a-secret-setting" } },
    },
  });
  await register("n2", "10.1.1.2", {
    NodeMeta: { rack: "7" },
    Service: { ID: "db1", Service: "db", Port: 5_432 },
    Checks: [{ CheckID: "c-db", Name: "tcp", ServiceID: "db1", Status: "critical", Output: "refused" }],
  });
}

async function tokens(agent: Agent): Promise<Tokens> {
  const made: Record<string, string> = {};
  for (const [name, rules] of Object.entries(RULES)) {
    // oxlint-disable-next-line no-await-in-loop -- a token names its policy, so one comes after the other.
    await agent.json("PUT", "/v1/acl/policy", { Name: `live-${name}`, Rules: rules });
    made[name] = randomUUID();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await agent.json("PUT", "/v1/acl/token", { SecretID: made[name], Policies: [{ Name: `live-${name}` }] });
  }
  return made as unknown as Tokens;
}

/** Plants everything, with a level of `large` keys where it is not 0. */
export async function seed(agent: Agent, large: number): Promise<Tokens> {
  await agent.put([
    ["app/config", '{"limit":10,"id":9007199254740993}'],
    ["app/text", TEXT],
    ["app/empty", ""],
    ["app/bytes", Buffer.from([0, 0xff, 0xfe, 1])],
    ["app/flags", "x", "18446744073709551615"],
    ["app/secret/x", "nobody's"],
    ["app/sub/c", "3"],
    ["app/sub/", "a key named like its folder"],
    ["other/y", "4"],
    ...ODD.map((key) => [key, key] as const),
  ]);
  await agent.put([...range(MANY)].map((at) => [`many/${nameOf(at)}`, String(at)] as const));
  await agent.put([...range(BIG)].map((at) => [`big/${nameOf(at)}`, "x".repeat(260_000)] as const));
  await services(agent);
  if (large > 0) {
    await agent.put(
      (function* () {
        for (const at of range(large)) yield [`large/${nameOf(at)}`, String(at)] as const;
      })(),
    );
  }
  return tokens(agent);
}
