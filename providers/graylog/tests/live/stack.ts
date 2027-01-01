/**
 * The live check's servers, for one tested version of Graylog at a time: Graylog with the storage and the database it
 * needs, and a gateway in front that serves it under a path of its own. They run in containers of this check's own
 * names, with ports that Docker chooses on this machine alone and 2 CPUs and 4 GB together, and `stopServers` removes
 * them, also after a failed start. None of the images asks for a licence to be accepted, and none is given a key.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Servers {
  readonly version: string;
  /** The ports of Graylog, of its input for messages, of its storage and of the gateway. */
  readonly main: number;
  readonly gelf: number;
  readonly storage: number;
  readonly gate: number;
  /** The administrator's password, made for this run. */
  readonly admin: string;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);
const GATEWAY = "nginx@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce";
/** What each version is run with: OpenSearch 2.15.0 and MongoDB 7.0, and OpenSearch 3.8.0 and MongoDB 8.0. */
const BESIDE: Readonly<Record<string, { readonly storage: string; readonly database: string }>> = {
  "6.0.14": {
    storage: "opensearchproject/opensearch@sha256:1963b3ece46dfe1a17cd633fb2e9cea22bd20753a295f39c2f513ce0070cad42",
    database: "mongo@sha256:2e7d41a1f44c2298ee549ab9be485f1e09fc80864b39d55b2a738d7bd8651208",
  },
  "7.2.3": {
    storage: "opensearchproject/opensearch@sha256:fafe3fc3587088674669235575aa166228c48bdb940294a8cdbbc1da75236a40",
    database: "mongo@sha256:c64925bc6136f6046740ea268a9d0e6a989121bbc4bb788c944520005c368fb6",
  },
};

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_GRAYLOG_PREFIX ?? "libredb-graylog-live";
const NAMES = {
  main: PREFIX,
  storage: `${PREFIX}-storage`,
  database: `${PREFIX}-database`,
  gate: `${PREFIX}-gate`,
} as const;
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 240_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function stopServers(): void {
  for (const command of [
    ["rm", "--force", "--volumes", ...Object.values(NAMES)],
    ["network", "rm", NETWORK],
  ]) {
    try {
      execFileSync("docker", command, { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start and a second stop do.
    }
  }
}

/** The gateway: one path that hands a request on, one that takes a header out of it, and one that redirects. */
const GATEWAY_SETTINGS = `events {}
http {
  access_log off;
  server {
    listen 8080;
    client_max_body_size 1m;
    location /logs/ { proxy_pass http://main:9000/; }
    location /plain/ { proxy_set_header X-Requested-By ""; proxy_pass http://main:9000/; }
    location /moved/ { return 302 http://gateway.invalid/; }
  }
}
`;

const portOf = (name: string, inside: number): number =>
  Number(/:(\d+)\s/.exec(docker("port", name, `${inside}/tcp`))?.[1]);

export type Who = readonly [user: string, password: string];

/** Asks Graylog's API straight, and not through the package. */
export async function ask(
  { main, admin }: Servers,
  path: string,
  body?: unknown,
  { method = body === undefined ? "GET" : "POST", who = ["admin", admin] }: { method?: string; who?: Who } = {},
): Promise<Response> {
  return fetch(`http://127.0.0.1:${main}/api/${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(who.join(":")).toString("base64")}`,
      accept: "application/json",
      "content-type": "application/json",
      "x-requested-by": "live check",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
}

/** Waits until Graylog runs, which it does half a minute or more after its start. */
async function ready(servers: Servers): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const lifecycle = await ask(servers, "system").then(
      async (response) => (response.ok ? ((await response.json()) as { lifecycle?: unknown }).lifecycle : undefined),
      () => undefined,
    );
    if (lifecycle === "running") return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sleep(1_000);
  }
  throw new Error(`Graylog did not run after ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Starts the servers of `version`, the gateway's settings written into `scratch`. */
export async function startServers(version: string, scratch: string): Promise<Servers> {
  stopServers();
  const image = tested.find((each) => each.version === version)?.image;
  const beside = BESIDE[version];
  if (image === undefined || beside === undefined) throw new Error(`no images of Graylog ${version} are named`);
  const admin = randomBytes(12).toString("hex");
  mkdirSync(scratch, { recursive: true });
  const settings = join(scratch, "nginx.conf");
  writeFileSync(settings, GATEWAY_SETTINGS, { mode: 0o644 });
  const run = (name: string, alias: string, cpus: string, memory: string, more: readonly string[], of: string[]) =>
    docker(
      ...["run", "--detach", "--name", name, "--network", NETWORK, "--network-alias", alias],
      ...["--cpus", cpus, "--memory", memory, ...more, ...of],
    );
  const publish = (...ports: number[]) => ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]);
  const settingsOf = (values: Readonly<Record<string, string>>) =>
    Object.entries(values).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

  docker("network", "create", NETWORK);
  run(NAMES.database, "database", "0.2", "420m", [], [beside.database, "--wiredTigerCacheSizeGB", "0.25"]);
  const storage = settingsOf({
    "discovery.type": "single-node",
    DISABLE_SECURITY_PLUGIN: "true",
    DISABLE_INSTALL_DEMO_CONFIG: "true",
    OPENSEARCH_JAVA_OPTS: "-Xms900m -Xmx900m",
    "action.auto_create_index": "false",
  });
  run(NAMES.storage, "storage", "0.8", "1650m", [...publish(9200), ...storage], [beside.storage]);
  const graylog = settingsOf({
    GRAYLOG_SERVER_JAVA_OPTS: "-Xms1g -Xmx1g -Xlog:gc*:file=/tmp/gc.log",
    GRAYLOG_NODE_ID_FILE: "/usr/share/graylog/data/config/node-id",
    GRAYLOG_PASSWORD_SECRET: randomBytes(48).toString("hex"),
    GRAYLOG_ROOT_PASSWORD_SHA2: createHash("sha256").update(admin).digest("hex"),
    GRAYLOG_HTTP_BIND_ADDRESS: "0.0.0.0:9000",
    GRAYLOG_ELASTICSEARCH_HOSTS: "http://storage:9200",
    GRAYLOG_MONGODB_URI: "mongodb://database:27017/graylog",
    // Nothing is reported outside.
    GRAYLOG_TELEMETRY_ENABLED: "false",
    GRAYLOG_VERSIONCHECKS: "false",
  });
  const from = `${image.repository}@${image.digest}`;
  run(NAMES.main, "main", "0.9", "1850m", [...publish(9000, 12201), ...graylog], [from]);
  const gate = [...publish(8080), "--volume", `${settings}:/etc/nginx/nginx.conf:ro`];
  run(NAMES.gate, "gate", "0.1", "64m", gate, [GATEWAY]);
  const servers: Servers = {
    version,
    main: portOf(NAMES.main, 9000),
    gelf: portOf(NAMES.main, 12201),
    storage: portOf(NAMES.storage, 9200),
    gate: portOf(NAMES.gate, 8080),
    admin,
  };
  await ready(servers);
  return servers;
}

/** Asks the storage behind Graylog, as no client of Graylog can. */
export async function askStorage({ storage }: Servers, path: string, method = "GET"): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${storage}/${path}`, { method, signal: AbortSignal.timeout(60_000) });
  return response.json();
}

/** The number of messages in each of Graylog's indices and of documents in each collection of its database. */
export async function stored(servers: Servers): Promise<Readonly<Record<string, number>>> {
  const indices = (await askStorage(servers, "_cat/indices/graylog_*,bank_*,gl-*?format=json")) as {
    readonly index: string;
    readonly "docs.count": string;
  }[];
  const script =
    "JSON.stringify(Object.fromEntries(db.getCollectionNames().sort().map((c) => [c, db[c].countDocuments()])))";
  const collections = docker("exec", NAMES.database, "mongosh", "--quiet", "graylog", "--eval", script);
  return {
    ...Object.fromEntries(indices.map(({ index, "docs.count": count }) => [`index ${index}`, Number(count)])),
    ...(JSON.parse(collections) as Record<string, number>),
  };
}

/** What the server wrote last of itself, which tells who a document that came meanwhile is of. */
export async function lastWritten(servers: Servers): Promise<string> {
  const script =
    "JSON.stringify([db.system_messages, db.notifications].map((c) => c.find().sort({ _id: -1 }).limit(1).toArray()))";
  const events = await askStorage(servers, "gl-system-events_*/_search?size=3");
  return `${docker("exec", NAMES.database, "mongosh", "--quiet", "graylog", "--eval", script)}${JSON.stringify(events)}`;
}

/** Takes the one shard of the second index set away, as a lost disk does. Nothing brings it back in this run. */
export async function loseShard(servers: Servers): Promise<void> {
  const [found] = (await askStorage(servers, "_cat/indices/bank_0?format=json")) as [{ readonly uuid: string }];
  const shard = `/usr/share/opensearch/data/nodes/0/indices/${found.uuid}/0`;
  await askStorage(servers, "bank_0/_close", "POST");
  docker("exec", NAMES.storage, "mv", `${shard}/index`, `${shard}/away`);
  await askStorage(servers, "bank_0/_open?wait_for_active_shards=0", "POST");
  for (let tries = 0; tries < 60; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only while the state is another.
    const { status } = (await (await ask(servers, "system/indexer/cluster/health")).json()) as { status?: unknown };
    if (status === "red") return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sleep(1_000);
  }
  throw new Error("the storage did not report the lost shard");
}

const SEARCH_LIMITS = "system/cluster_config/org.graylog2.indexer.searches.SearchesClusterConfig";

/** Sets the longest range a search may have, as an ISO 8601 duration; "PT0S" is none. */
export async function limitRange(servers: Servers, longest: string): Promise<void> {
  const settings = (await (await ask(servers, SEARCH_LIMITS)).json()) as object;
  const changed = await ask(
    servers,
    SEARCH_LIMITS,
    { ...settings, query_time_range_limit: longest },
    { method: "PUT" },
  );
  if (!changed.ok) throw new Error(`the range limit was answered ${changed.status}`);
  // The server reads its settings again some seconds later.
  await sleep(4_000);
}
