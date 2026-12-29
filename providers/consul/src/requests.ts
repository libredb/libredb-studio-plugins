/**
 * The closed table of requests: every one the package can send, with whether it writes. A caller names a request and
 * hands over what it is about, a prefix, keys or a value; its address and its body are formed here and nowhere else.
 *
 * The values of keys are read through a transaction, which takes a key exactly as it is written. Such a read is a PUT
 * whose body holds the one verb `get-or-empty`, and no caller hands over a verb. What writes is a request of its own.
 */

export type HealthState = "any" | "passing" | "warning" | "critical";

/** Marks a read that any server may answer, also one behind the leader. */
interface MayBeStale {
  readonly stale?: boolean;
}

export type ConsulRequest =
  | { readonly name: "version" | "leader" | "peers" | "datacenters" | "usage" | "autopilot" }
  | ({ readonly name: "services" | "nodes" } & MayBeStale)
  | ({ readonly name: "nodeServices" | "healthNode"; readonly node: string } & MayBeStale)
  | ({ readonly name: "healthService" | "healthChecks"; readonly service: string } & MayBeStale)
  | ({ readonly name: "healthState"; readonly state: HealthState } & MayBeStale)
  | ({ readonly name: "names"; readonly prefix: string; readonly separator?: string } & MayBeStale)
  | ({ readonly name: "read"; readonly keys: readonly string[] } & MayBeStale)
  | {
      readonly name: "put";
      readonly key: string;
      readonly value: Buffer;
      /** The digits of an unsigned 64-bit number. */
      readonly flags: string;
      /** The digits of the index the key must still have, 0 for a key that is not there; absent for any. */
      readonly index?: string;
    }
  | { readonly name: "delete"; readonly key: string; readonly index?: string }
  | { readonly name: "deleteTree"; readonly prefix: string };

export type RequestName = ConsulRequest["name"];
type RequestOf<Name extends RequestName> = Extract<ConsulRequest, { readonly name: Name }>;

/** The most keys one read takes. With values of the server's default limit its answer is some 22 MB. */
export const READ_KEYS = 32;

interface Formed {
  readonly path: string;
  readonly query?: readonly (readonly [name: string, value: string])[];
  readonly body?: string;
}

interface RequestRow<Request> {
  readonly method: "GET" | "PUT";
  readonly writes: boolean;
  /** What a token without the right is told it may not do. */
  readonly does: string;
  /** Whether it names the connection's datacenter. */
  readonly inDatacenter: boolean;
  /** The statuses that answer it. */
  readonly statuses: readonly number[];
  form(request: Request): Formed;
}

const DIGITS = /^\d{1,20}$/;
const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** `text` as a part of an address, byte by byte, with the characters of `kept` left as they are. */
function encoded(text: string, kept = ""): string {
  let written = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const character = String.fromCharCode(byte);
    written +=
      UNRESERVED.test(character) || kept.includes(character)
        ? character
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return written;
}

/** Digits as a number of JSON, each of them kept. */
function digits(written: string): string {
  if (!DIGITS.test(written)) throw new Error("A number of a request is written in digits.");
  return written;
}

/** One operation of a transaction. `more` is JSON text the table itself wrote. */
const operation = (verb: string, key: string, more = ""): string =>
  `{"KV":{"Verb":"${verb}","Key":${JSON.stringify(key)}${more}}}`;

const transaction = (operations: readonly string[]): Formed => ({
  path: "/v1/txn",
  body: `[${operations.join(",")}]`,
});

const indexOf = (index: string | undefined): string => (index === undefined ? "" : `,"Index":${digits(index)}`);

/** A transaction that also answers what was there before the write. */
const change = (verb: string, key: string, more: string): Formed =>
  transaction([operation("get-or-empty", key), operation(verb, key, more)]);

const get = <Request>(
  does: string,
  form: (request: Request) => Formed,
  more: { readonly inDatacenter?: boolean; readonly statuses?: readonly number[] } = {},
): RequestRow<Request> =>
  Object.freeze({ method: "GET", writes: false, does, inDatacenter: true, statuses: [200], form, ...more } as const);

const put = <Request>(does: string, writes: boolean, form: (request: Request) => Formed): RequestRow<Request> =>
  Object.freeze({ method: "PUT", writes, does, inDatacenter: true, statuses: [200], form } as const);

export const CONSUL_REQUESTS: { readonly [Name in RequestName]: RequestRow<RequestOf<Name>> } = Object.freeze({
  version: get("read the agent's version", () => ({ path: "/v1/agent/version" }), { inDatacenter: false }),
  leader: get("read the leader", () => ({ path: "/v1/status/leader" })),
  peers: get("read the servers", () => ({ path: "/v1/status/peers" })),
  datacenters: get("list datacenters", () => ({ path: "/v1/catalog/datacenters" }), { inDatacenter: false }),
  services: get("list services", () => ({ path: "/v1/catalog/services" })),
  nodes: get("list nodes", () => ({ path: "/v1/catalog/nodes" })),
  nodeServices: get("read this node", ({ node }: RequestOf<"nodeServices">) => ({
    path: `/v1/catalog/node-services/${encoded(node)}`,
  })),
  healthService: get("read this service", ({ service }: RequestOf<"healthService">) => ({
    path: `/v1/health/service/${encoded(service)}`,
  })),
  healthChecks: get("read the checks of this service", ({ service }: RequestOf<"healthChecks">) => ({
    path: `/v1/health/checks/${encoded(service)}`,
  })),
  healthNode: get("read the checks of this node", ({ node }: RequestOf<"healthNode">) => ({
    path: `/v1/health/node/${encoded(node)}`,
  })),
  healthState: get("read checks", ({ state }: RequestOf<"healthState">) => ({
    path: `/v1/health/state/${encoded(state)}`,
  })),
  usage: get("read the usage", () => ({ path: "/v1/operator/usage" })),
  // A datacenter whose servers are not all healthy is answered with 429 and the same body.
  autopilot: get("read the state of the servers", () => ({ path: "/v1/operator/autopilot/health" }), {
    statuses: [200, 429],
  }),
  // An empty list is answered with 404 and no body.
  names: get(
    "list keys",
    ({ prefix, separator }: RequestOf<"names">) => ({
      path: `/v1/kv/${encoded(prefix, "/")}`,
      query: [["keys", ""], ...(separator === undefined ? [] : [["separator", separator] as const])],
    }),
    { statuses: [200, 404] },
  ),
  read: put("read keys", false, ({ keys }: RequestOf<"read">) => {
    if (keys.length === 0 || keys.length > READ_KEYS) throw new Error(`A read takes 1 to ${READ_KEYS} keys.`);
    return transaction(keys.map((key) => operation("get-or-empty", key)));
  }),
  put: put("write this key", true, ({ key, value, flags, index }: RequestOf<"put">) =>
    change(
      index === undefined ? "set" : "cas",
      key,
      `,"Value":"${value.toString("base64")}","Flags":${digits(flags)}${indexOf(index)}`,
    ),
  ),
  delete: put("delete this key", true, ({ key, index }: RequestOf<"delete">) =>
    change(index === undefined ? "delete" : "delete-cas", key, indexOf(index)),
  ),
  deleteTree: put("delete the keys under this prefix", true, ({ prefix }: RequestOf<"deleteTree">) =>
    transaction([operation("delete-tree", prefix)]),
  ),
});

export type RequestFacts = Pick<RequestRow<never>, "method" | "writes" | "does" | "statuses">;

/** What the table says of a request, whatever it is about. */
export const factsOf = ({ name }: ConsulRequest): RequestFacts => CONSUL_REQUESTS[name];

export interface Target {
  readonly path: string;
  readonly query: string;
  readonly body: string | undefined;
}

/** The address and the body of `request` on a connection to `datacenter`. */
export function targetOf(request: ConsulRequest, datacenter: string | undefined): Target {
  const { form, inDatacenter } = CONSUL_REQUESTS[request.name] as RequestRow<ConsulRequest>;
  const { path, query = [], body } = form(request);
  const members = [
    ...query,
    ...(inDatacenter && datacenter !== undefined ? [["dc", datacenter] as const] : []),
    ...("stale" in request && request.stale === true ? [["stale", ""] as const] : []),
  ];
  return { path, query: members.map(([name, value]) => `${name}=${encoded(value)}`).join("&"), body };
}
