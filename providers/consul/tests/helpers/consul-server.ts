/**
 * An in-process agent: a small store and catalog behind the routes the package asks for, answering in the forms the
 * live servers answered in (tests/fixtures). It records every request, and a test can take one over to refuse, hold or
 * break it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** A text is sent as it is, anything else as JSON. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly method: string;
  /** The path as it was sent, without the query. */
  readonly path: string;
  readonly query: URLSearchParams;
  /** The method, the path and the query. */
  readonly target: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The verbs of a transaction, in order. */
  readonly verbs: readonly string[];
}

export interface Entry {
  readonly value: Buffer;
  /** Digits, since the flags are an unsigned 64-bit number. */
  readonly flags: string;
  readonly create: number;
  readonly modify: number;
  readonly lock: number;
  readonly session?: string;
}

/** Answers a request in the agent's place, or takes the response over by answering `null`; undefined leaves it. */
export type TakeOver = (request: Recorded, response: ServerResponse) => Answer | null | undefined | Promise<Answer>;

export interface ConsulServer {
  readonly port: number;
  readonly requests: Recorded[];
  readonly store: Map<string, Entry>;
  /** The names a token may not read. */
  readonly hidden: Set<string>;
  readonly sockets: { dialled: number; open: number };
  take: TakeOver | undefined;
  /** Puts a key as another client would. */
  seed(key: string, value: string | Buffer, more?: Partial<Entry>): void;
  /** The targets asked for so far, in order. */
  asked(): string[];
  /** How many transactions that write arrived. */
  writes(): number;
  close(): Promise<void>;
}

const READS = new Set(["get-or-empty"]);

const NODE = Object.freeze({
  ID: "00000000-0000-0000-0000-000000000001",
  Node: "n1",
  Address: "10.1.1.1",
  Datacenter: "dc1",
  TaggedAddresses: null,
  Meta: { rack: "7" },
  CreateIndex: 21,
  ModifyIndex: 21,
});

const check = (name: string, status: string, more: object = {}) => ({
  Node: "n1",
  CheckID: name,
  Name: name,
  Status: status,
  Notes: "",
  Output: "line 1\nline 2",
  ServiceID: "",
  ServiceName: "",
  ServiceTags: [],
  Type: "",
  Definition: {},
  ...more,
});

const SERVICE = Object.freeze({
  ID: "web1",
  Service: "web",
  Tags: ["t1", "a,b"],
  Address: "10.9.9.9",
  TaggedAddresses: null,
  Meta: { version: "2" },
  Port: 80,
  Weights: { Passing: 3, Warning: 1 },
  Proxy: { Mode: "", Config: { some_setting: "a-secret-setting" } },
  Connect: { SidecarService: "a-secret-setting" },
});

const CATALOG: Readonly<Record<string, unknown>> = {
  "/v1/agent/version": { SHA: "", BuildDate: "", HumanVersion: "2.1.1", FIPS: "" },
  "/v1/status/leader": "10.1.1.1:8300",
  "/v1/status/peers": ["10.1.1.1:8300"],
  "/v1/catalog/datacenters": ["dc1", "dc2"],
  "/v1/catalog/services": { consul: [], web: ["t1", "a,b"] },
  "/v1/catalog/nodes": [NODE],
  "/v1/catalog/node-services/n1": { Node: NODE, Services: [SERVICE] },
  "/v1/health/service/consul": [
    { Node: NODE, Service: { ...SERVICE, Service: "consul", ID: "consul", Address: "", Port: 8300 }, Checks: [] },
  ],
  "/v1/health/service/web": [
    { Node: NODE, Service: SERVICE, Checks: [check("serfHealth", "passing"), check("c1", "warning")] },
  ],
  "/v1/health/checks/web": [check("c1", "warning", { ServiceName: "web", ServiceID: "web1" })],
  "/v1/health/node/n1": [check("serfHealth", "passing"), check("c1", "warning")],
  "/v1/health/state/any": [check("serfHealth", "passing"), check("c1", "critical")],
  "/v1/health/state/critical": [check("c1", "critical")],
  "/v1/health/state/passing": [check("serfHealth", "passing")],
  "/v1/health/state/warning": [],
  "/v1/operator/usage": { Usage: { dc1: { Services: 2, ServiceInstances: 3, Nodes: 1 } }, Index: 22 },
  "/v1/operator/autopilot/health": { Healthy: true, FailureTolerance: 1, Servers: [{ Name: "n1", Voter: true }] },
};

interface Operation {
  readonly KV: { readonly Verb: string; readonly Key: string; readonly Value?: string; readonly Index?: number };
}

const bytes = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));

export async function consulServer(tls?: {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
  readonly requestCert?: boolean;
  readonly rejectUnauthorized?: boolean;
}): Promise<ConsulServer> {
  const store = new Map<string, Entry>();
  const hidden = new Set<string>();
  const requests: Recorded[] = [];
  const sockets = { dialled: 0, open: 0 };
  let index = 20;

  const shown = (key: string, { value, flags, create, modify, lock, session }: Entry, withValue = true) =>
    `{"KV":{"LockIndex":${lock},"Key":${JSON.stringify(key)},"Flags":${flags},"Value":${
      withValue && value.length > 0 ? `"${value.toString("base64")}"` : "null"
    },${session === undefined ? "" : `"Session":"${session}",`}"CreateIndex":${create},"ModifyIndex":${modify}}}`;
  const NONE: Entry = { value: Buffer.alloc(0), flags: "0", create: 0, modify: 0, lock: 0 };

  function transaction(text: string): Answer {
    const operations = JSON.parse(text) as Operation[];
    const results: string[] = [];
    let filtered = false;
    const stale = (at: number, verb: string, key: string): Answer => ({
      status: 409,
      body: { Results: null, Errors: [{ OpIndex: at, What: `failed to ${verb} key "${key}", index is stale` }] },
    });
    const next = new Map(store);
    for (const [at, { KV }] of operations.entries()) {
      const { Verb: verb, Key: key, Value: written = "", Index: expected } = KV;
      const there = next.get(key);
      if (verb === "get-or-empty") {
        if (hidden.has(key)) filtered = true;
        else results.push(shown(key, there ?? NONE));
      } else if (verb === "set" || verb === "cas") {
        if (verb === "cas" && expected !== (there?.modify ?? 0)) return stale(at, "set", key);
        index += 1;
        const flags = /"Verb":"(?:set|cas)".*?"Flags":(\d+)/.exec(text)?.[1] ?? "0";
        const entry = {
          value: Buffer.from(written, "base64"),
          flags,
          create: there?.create ?? index,
          modify: index,
          lock: 0,
        };
        next.set(key, entry);
        results.push(shown(key, entry, false));
      } else if (verb === "delete" || verb === "delete-cas") {
        if (verb === "delete-cas" && there !== undefined && expected !== there.modify) return stale(at, "delete", key);
        next.delete(key);
      } else if (verb === "delete-tree") {
        for (const each of next.keys()) if (each.startsWith(key)) next.delete(each);
      } else throw new Error(`the agent knows no verb ${verb}`);
    }
    store.clear();
    for (const [key, entry] of next) store.set(key, entry);
    return { body: `{"Results":[${results.join(",")}],"Errors":null,"ResultsFilteredByACLs":${filtered}}` };
  }

  function names({ path, query }: Recorded): Answer {
    const prefix = decodeURIComponent(path.slice("/v1/kv/".length));
    const separator = query.get("separator") ?? "";
    const found = new Set<string>();
    let filtered = false;
    for (const key of [...store.keys()].sort(bytes)) {
      if (!key.startsWith(prefix)) continue;
      if (hidden.has(key)) {
        filtered = true;
        continue;
      }
      const end = separator === "" ? -1 : key.indexOf(separator, prefix.length);
      found.add(end === -1 ? key : key.slice(0, end + separator.length));
    }
    const headers: Record<string, string> = filtered ? { "x-consul-results-filtered-by-acls": "true" } : {};
    return found.size === 0 ? { status: 404, body: "", headers } : { body: [...found], headers };
  }

  function answer(request: Recorded): Answer {
    if (request.path === "/v1/txn") return transaction(request.text);
    if (request.path.startsWith("/v1/kv/")) return names(request);
    const path = decodeURIComponent(request.path);
    if (Object.hasOwn(CATALOG, path))
      return { body: CATALOG[path] === null ? "null" : CATALOG[path], headers: JSON_TEXT };
    if (path.startsWith("/v1/health/")) return { body: [] };
    if (path.startsWith("/v1/catalog/node-services/")) return { body: { Node: null, Services: null } };
    return { status: 404, body: "Invalid URL path: not a recognized HTTP API endpoint" };
  }
  const JSON_TEXT = { "x-test-json": "1" };

  const server_: { take: TakeOver | undefined } = { take: undefined };
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const target = incoming.url ?? "";
    const [path = "", query = ""] = target.split("?");
    const verbs = [...text.matchAll(/"Verb":"([a-z-]+)"/g)].map((match) => match[1] as string);
    const recorded: Recorded = {
      method: incoming.method ?? "",
      path,
      query: new URLSearchParams(query),
      target: `${incoming.method} ${target}`,
      text,
      headers: incoming.headers as Recorded["headers"],
      verbs,
    };
    requests.push(recorded);
    const taken = await server_.take?.(recorded, response);
    if (taken === null) return;
    const { status = 200, headers = {}, body = "" } = taken ?? answer(recorded);
    const { "x-test-json": asJson, ...sent } = headers;
    response.writeHead(status, { "x-consul-default-acl-policy": "allow", "content-type": "application/json", ...sent });
    response.end(typeof body === "string" && asJson === undefined ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  // An agent keeps an idle connection for longer than a test runs, and a runtime's own few seconds end one.
  server.keepAliveTimeout = 200_000;
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(server_, {
    port: (server.address() as AddressInfo).port,
    requests,
    store,
    hidden,
    sockets,
    seed(key: string, value: string | Buffer, more: Partial<Entry> = {}) {
      index += 1;
      store.set(key, {
        value: Buffer.from(value as string),
        flags: "0",
        create: index,
        modify: index,
        lock: 0,
        ...more,
      });
    },
    asked: () => requests.map(({ target }) => target),
    writes: () => requests.filter(({ verbs }) => verbs.some((verb) => !READS.has(verb))).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}
