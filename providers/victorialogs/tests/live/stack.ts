/**
 * The live check's servers, for one tested version of VictoriaLogs at a time: a server, one whose limits are all set
 * low, a cluster of a select node and two storage nodes, and a gateway in front of the first that asks for a sign-in
 * and serves it under a path of its own. They run in containers of this check's own names, with ports that Docker
 * chooses on this machine alone and 2 CPUs together, and `stopServers` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Servers {
  readonly version: string;
  /** The ports of the server, of the one with low limits, of the cluster's select node and of the gateway. */
  readonly main: number;
  readonly tight: number;
  readonly cluster: number;
  readonly gate: number;
  /** The container of a storage node, for the check to stop and to start again. */
  readonly storage: string;
  /** What the gateway lets in, made for this run. */
  readonly user: string;
  readonly password: string;
  readonly token: string;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);
const GATEWAY = "nginx@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_VICTORIALOGS_PREFIX ?? "libredb-victorialogs-live";
const NAMES = {
  main: PREFIX,
  tight: `${PREFIX}-tight`,
  first: `${PREFIX}-storage-1`,
  second: `${PREFIX}-storage-2`,
  cluster: `${PREFIX}-select`,
  gate: `${PREFIX}-gate`,
} as const;
const NETWORK = `${PREFIX}-net`;
const PORT = 9_428;
const START_TIMEOUT_MS = 90_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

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

const LOW = ["-search.maxQueryTimeRange=2h", "-search.maxQueryDuration=5s", "-search.maxConcurrentRequests=1"];
/** A limit the older version does not have. */
const SHORT_QUERIES = "-search.maxQueryLen=300";

/** The gateway: the reading API alone, under a path of its own, and no address of a request's own making. */
const gateway = (basic: string, token: string): string => `events {}
http {
  access_log off;
  map_hash_bucket_size 256;
  map $http_authorization $known { default ""; "Basic ${basic}" yes; "Bearer ${token}" yes; }
  server {
    listen 8080;
    location /logs/select/ {
      if ($known = "") { return 401; }
      proxy_pass http://main:${PORT}/select/;
    }
    location /moved/ { return 302 http://gateway.invalid/; }
  }
}
`;

const portOf = (name: string, inside: number): number =>
  Number(/:(\d+)\s/.exec(docker("port", name, `${inside}/tcp`))?.[1]);

async function ready(port: number): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const said = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.text(),
      () => "",
    );
    if (said.trim() === "OK") return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`VictoriaLogs was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Starts the servers of `version`, the gateway's settings written into `scratch`. */
export async function startServers(version: string, scratch: string): Promise<Servers> {
  stopServers();
  const image = tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of VictoriaLogs ${version}`);
  const [user, password, token] = [
    "logs-reader",
    randomBytes(12).toString("hex"),
    `live_${randomBytes(12).toString("hex")}`,
  ];
  mkdirSync(scratch, { recursive: true });
  const conf = join(scratch, "nginx.conf");
  writeFileSync(conf, gateway(btoa(`${user}:${password}`), token), { mode: 0o644 });
  const started = (name: string, alias: string, cpus: string, memory: string, port: number, ...rest: string[]) =>
    docker(
      ...["run", "--detach", "--name", name, "--network", NETWORK, "--network-alias", alias],
      ...["--cpus", cpus, "--memory", memory, "--publish", `127.0.0.1::${port}`, ...rest],
    );
  const victoria = (name: string, alias: string, cpus: string, memory: string, ...flags: string[]) =>
    started(name, alias, cpus, memory, PORT, `${image.repository}@${image.digest}`, "-loggerLevel=WARN", ...flags);
  docker("network", "create", NETWORK);
  victoria(NAMES.main, "main", "1.2", "1500m");
  victoria(NAMES.tight, "tight", "0.1", "200m", ...LOW, ...(version === VERSIONS[0] ? [] : [SHORT_QUERIES]));
  victoria(NAMES.first, "storage-1", "0.2", "300m");
  victoria(NAMES.second, "storage-2", "0.2", "300m");
  victoria(NAMES.cluster, "select", "0.2", "300m", `-storageNode=storage-1:${PORT},storage-2:${PORT}`);
  started(NAMES.gate, "gate", "0.1", "100m", 8080, "--volume", `${conf}:/etc/nginx/nginx.conf:ro`, GATEWAY);
  const ports = [NAMES.main, NAMES.tight, NAMES.cluster, NAMES.first, NAMES.second].map((name) => portOf(name, PORT));
  await Promise.all(ports.map(ready));
  const [main = 0, tight = 0, cluster = 0] = ports;
  const gate = portOf(NAMES.gate, 8080);
  return { version, main, tight, cluster, gate, storage: NAMES.second, user, password, token };
}

/** The headers that name a tenant such as `7:2`. */
export function tenantHeaders(tenant = "0"): Record<string, string> {
  const [account = "0", project = "0"] = tenant.split(":");
  return { accountid: account, projectid: project };
}

/** The answer of a query straight from a server, and not through the package. */
export async function ask(port: number, query: string, tenant?: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/select/logsql/query`, {
    method: "POST",
    headers: tenantHeaders(tenant),
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(60_000),
  });
  return response.text();
}
