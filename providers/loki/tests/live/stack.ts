/**
 * The live check's servers, for one tested version of Loki at a time: a server with tenants, one without tenants whose
 * limits are all set low, and a gateway in front of the first that asks for a sign-in and serves it under a path of its
 * own. They run in containers of this check's own names, with ports that Docker chooses on this machine alone and 2
 * CPUs together, and `stopServers` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Servers {
  readonly version: string;
  /** The ports of the server with tenants, of the one with low limits and of the gateway. */
  readonly main: number;
  readonly tight: number;
  readonly gate: number;
  /** What the gateway lets in, made for this run. */
  readonly user: string;
  readonly password: string;
  readonly token: string;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);
const GATEWAY = "nginx@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_LOKI_PREFIX ?? "libredb-loki-live";
const NAMES = { main: PREFIX, tight: `${PREFIX}-tight`, gate: `${PREFIX}-gate` } as const;
const NETWORK = `${PREFIX}-net`;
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

/** The settings of a server, which reads JSON as the YAML it is. Nothing is reported outside. */
const settings = (tenants: boolean, limits: object): string =>
  JSON.stringify({
    auth_enabled: tenants,
    server: { http_listen_port: 3100, log_level: "warn" },
    common: {
      instance_addr: "127.0.0.1",
      path_prefix: "/loki",
      storage: { filesystem: { chunks_directory: "/loki/chunks", rules_directory: "/loki/rules" } },
      replication_factor: 1,
      ring: { kvstore: { store: "inmemory" } },
    },
    schema_config: {
      configs: [
        {
          from: "2020-10-24",
          store: "tsdb",
          object_store: "filesystem",
          schema: "v13",
          index: { prefix: "index_", period: "24h" },
        },
      ],
    },
    // The lines of a week ago are still where they arrived, so they are looked for there.
    querier: { multi_tenant_queries_enabled: tenants, query_ingesters_within: 0 },
    limits_config: { allow_structured_metadata: true, ...limits },
    analytics: { reporting_enabled: false },
  });

const ROOMY = {
  volume_enabled: true,
  ingestion_rate_mb: 64,
  ingestion_burst_size_mb: 128,
  per_stream_rate_limit: "64MB",
  per_stream_rate_limit_burst: "128MB",
  max_global_streams_per_user: 200_000,
};
const LOW = {
  max_entries_limit_per_query: 200,
  max_query_length: "2h",
  max_query_series: 3,
  max_query_range: "30m",
  required_labels: ["app"],
};

/** The gateway: known paths alone, and no address of a request's own making. The sign-in decides the tenant. */
const gateway = (basic: string, token: string): string => `events {}
http {
  access_log off;
  map_hash_bucket_size 256;
  map $http_authorization $tenant { default ""; "Basic ${basic}" shop; "Bearer ${token}" shop; }
  server {
    listen 8080;
    location /logs/ {
      if ($tenant = "") { return 401 "no\\n"; }
      proxy_set_header X-Scope-OrgID $tenant;
      proxy_pass http://main:3100/;
    }
    location /moved/ { return 302 http://gateway.invalid/; }
  }
}
`;

const portOf = (name: string, inside: number): number =>
  Number(/:(\d+)\s/.exec(docker("port", name, `${inside}/tcp`))?.[1]);

/** Waits for a server, which answers "Ingester not ready" for a while after its start. */
async function ready(port: number): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const said = await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.text(),
      () => "",
    );
    if (said.trim() === "ready") return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Loki was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Starts the servers of `version`, their settings written into `scratch`. */
export async function startServers(version: string, scratch: string): Promise<Servers> {
  stopServers();
  const image = tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of Loki ${version}`);
  const [user, password, token] = [
    "logs-reader",
    randomBytes(12).toString("hex"),
    `live_${randomBytes(12).toString("hex")}`,
  ];
  mkdirSync(scratch, { recursive: true });
  const file = (name: string, text: string): string => {
    writeFileSync(join(scratch, name), text, { mode: 0o644 });
    return join(scratch, name);
  };
  const run = (name: string, alias: string, cpus: string, memory: string, port: number, mount: string, of: string) =>
    docker(
      ...["run", "--detach", "--name", name, "--network", NETWORK, "--network-alias", alias],
      ...["--cpus", cpus, "--memory", memory, "--publish", `127.0.0.1::${port}`, "--volume", `${mount}:ro`, of],
    );
  const loki = `${image.repository}@${image.digest}`;
  const inside = "/etc/loki/local-config.yaml";
  docker("network", "create", NETWORK);
  run(NAMES.main, "main", "1.4", "2g", 3100, `${file("main.yaml", settings(true, ROOMY))}:${inside}`, loki);
  run(NAMES.tight, "tight", "0.4", "700m", 3100, `${file("tight.yaml", settings(false, LOW))}:${inside}`, loki);
  const conf = file("nginx.conf", gateway(btoa(`${user}:${password}`), token));
  run(NAMES.gate, "gate", "0.2", "100m", 8080, `${conf}:/etc/nginx/nginx.conf`, GATEWAY);
  const [main, tight, gate] = [portOf(NAMES.main, 3100), portOf(NAMES.tight, 3100), portOf(NAMES.gate, 8080)];
  await ready(main);
  await ready(tight);
  return { version, main, tight, gate, user, password, token };
}

/** Asks a server for `path` as one tenant, straight and not through the package. */
export function ask(
  port: number,
  path: string,
  tenant?: string,
  body?: string | Uint8Array<ArrayBuffer>,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/loki/api/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(tenant === undefined ? {} : { "x-scope-orgid": tenant }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(60_000),
  });
}
