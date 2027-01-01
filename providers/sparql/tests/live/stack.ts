/**
 * The live check's servers: one SPARQL server of the manifest at a time, and a gateway in front of it that asks for a
 * sign-in and writes down each address the server itself calls. They run in containers of this check's own names, with
 * ports that Docker chooses on this machine alone, no name server and no way to another network, and 2 CPUs together.
 * `stopServer` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

/** What each server needs to run, and where its endpoint is. */
interface Kind {
  readonly port: number;
  readonly path: string;
  /** What answers a GET before the endpoint is there, where the seed makes it. */
  readonly before?: string;
  /** A time limit in the server's own unit, for a query of this many seconds. */
  readonly timeout: ((seconds: number) => string) | null;
  readonly options: readonly string[];
  readonly command: readonly string[];
}

const DBA = randomBytes(12).toString("hex");
/** Builds the index of the seed on the first start, and serves it on each. */
const QLEVER = `mkdir -p /tmp/q && cd /tmp/q && { [ -f done ] || { echo '{"num-triples-per-batch":200000,"parser-integer-overflow-behavior":"overflowing-integers-become-doubles"}' > s.json && qlever-index -i kb -s s.json -f /live/seed.nq -F nq -g - -p false -f /live/default.nt -F nt -g - -p false > index.log 2>&1 && touch done; }; } && exec qlever-server -i kb -p 7019 -m 500MB -c 200MB -e 100MB`;

const KINDS: Readonly<Record<string, Kind>> = {
  "Apache Jena Fuseki": {
    port: 3_030,
    path: "/ds/query",
    timeout: (seconds) => `${seconds}`,
    options: [],
    command: [
      ...["java", "-Xmx600m", "-cp", "/jena-fuseki/fuseki-server.jar:/javalibs/*"],
      ...["org.apache.jena.fuseki.main.cmds.FusekiMainCmd", "--config", "/live/fuseki.ttl"],
    ],
  },
  "Eclipse RDF4J": {
    port: 8_080,
    path: "/rdf4j-server/repositories/kb",
    before: "/rdf4j-server/protocol",
    timeout: (seconds) => `${seconds}`,
    options: ["--env", "JAVA_OPTS=-Xmx600m"],
    command: [],
  },
  Oxigraph: {
    port: 7_878,
    path: "/query",
    timeout: null,
    options: [],
    command: ["serve", "--location", "/data", "--bind", "0.0.0.0:7878"],
  },
  "Virtuoso Open Source": {
    port: 8_890,
    path: "/sparql",
    timeout: (seconds) => `${seconds * 1_000}`,
    options: [
      ...["--env", `DBA_PASSWORD=${DBA}`, "--env", "VIRT_PARAMETERS_DIRSALLOWED=., ../vad, /live"],
      ...["--env", "VIRT_PARAMETERS_MAXQUERYMEM=200M"],
    ],
    command: [],
  },
  QLever: {
    port: 7_019,
    path: "/",
    timeout: (seconds) => `${seconds}s`,
    options: ["--entrypoint", "bash"],
    command: ["-c", QLEVER],
  },
};

export interface Server {
  readonly product: string;
  readonly version: string;
  /** The ports of the server and of the gateway. */
  readonly port: number;
  readonly gate: number;
  readonly path: string;
  /** What gives a query this check's short time limit, null where the server takes none. */
  readonly timeout: string | null;
  readonly container: string;
  readonly gateway: string;
  /** The gateway's address as the server reaches it. */
  readonly called: string;
  /** What the gateway lets in, made for this run. */
  readonly user: string;
  readonly password: string;
  readonly token: string;
}

export const PRODUCTS = manifest.compatibility.map(({ product, tested }) => ({ product, ...tested[0]! }));
const GATEWAY = "nginx@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_SPARQL_PREFIX ?? "libredb-sparql-live";
const NAMES = { server: PREFIX, gate: `${PREFIX}-gate` } as const;
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 120_000;

export const docker = (args: readonly string[], input?: string): string =>
  execFileSync("docker", [...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1_048_576,
    ...(input === undefined ? {} : { input }),
  });

export function stopServer(): void {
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

/** One store whose default graph is apart from the named ones, read at /ds/query and filled at /ds/data. */
const FUSEKI = `PREFIX fuseki: <http://jena.apache.org/fuseki#>
PREFIX tdb2: <http://jena.apache.org/2016/tdb#>
[] a fuseki:Service ; fuseki:name "ds" ;
  fuseki:endpoint [ fuseki:operation fuseki:query ; fuseki:name "query" ] ,
    [ fuseki:operation fuseki:gsp-rw ; fuseki:name "data" ] ;
  fuseki:dataset [ a tdb2:DatasetTDB2 ; tdb2:location "/tmp/store" ] .
`;

/** The gateway: the endpoint alone, under a path of its own, with a sign-in. */
const gateway = ({ port, path }: Kind, basic: string, token: string): string => `events {}
http {
  access_log off;
  resolver 127.0.0.11 valid=2s;
  map_hash_bucket_size 256;
  map $http_authorization $known { default ""; "Basic ${basic}" yes; "Bearer ${token}" yes; }
  server {
    listen 8080;
    proxy_buffering off;
    proxy_http_version 1.1;
    set $upstream server:${port};
    location = /kb/query {
      if ($known = "") { return 401; }
      proxy_set_header Authorization "";
      rewrite ^ ${path} break;
      proxy_pass http://$upstream;
    }
    location /called/ {
      access_log /dev/stdout;
      default_type application/sparql-results+json;
      return 200 '{"head":{"vars":["called"]},"results":{"bindings":[{"called":{"type":"literal","value":"called"}}]}}';
    }
    location /moved/ { return 302 http://gateway.invalid/; }
    location / { default_type text/html; return 200 '<!DOCTYPE html><title>Portal</title>'; }
  }
}
`;

const portOf = (name: string, inside: number): number =>
  Number(/:(\d+)\s/.exec(docker(["port", name, `${inside}/tcp`]))?.[1]);

async function ready(port: number, path: string, method: "GET" | "POST" = "POST"): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    const status = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(method === "GET" ? {} : { body: new URLSearchParams({ query: "ASK { }" }) }),
      signal: AbortSignal.timeout(2_000),
    }).then(
      (response) => response.status,
      () => 0,
    );
    if (status === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the server was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Starts a server of the manifest. `scratch` holds its settings and the seed, which the container reads at /live. */
export async function startServer({ product, version, image }: (typeof PRODUCTS)[number], scratch: string) {
  stopServer();
  const kind = KINDS[product];
  if (kind === undefined) throw new Error(`the live check does not know how to start ${product}`);
  const user = "kb-reader";
  const password = randomBytes(12).toString("hex");
  const token = `live_${randomBytes(12).toString("hex")}`;
  mkdirSync(scratch, { recursive: true });
  const conf = join(scratch, "nginx.conf");
  writeFileSync(conf, gateway(kind, btoa(`${user}:${password}`), token), { mode: 0o644 });
  writeFileSync(join(scratch, "fuseki.ttl"), FUSEKI, { mode: 0o644 });
  // Without masquerading nothing of this network leaves the machine, while its published ports still answer on it.
  docker(["network", "create", "--opt", "com.docker.network.bridge.enable_ip_masquerade=false", NETWORK]);
  const started = (name: string, alias: string, cpus: string, memory: string, port: number, rest: readonly string[]) =>
    docker([
      ...["run", "--detach", "--name", name, "--network", NETWORK, "--network-alias", alias, "--dns", "127.0.0.1"],
      ...["--cpus", cpus, "--memory", memory, "--publish", `127.0.0.1::${port}`, ...rest],
    ]);
  started(NAMES.server, "server", "1.9", "1400m", kind.port, [
    ...["--volume", `${scratch}:/live:ro`, ...kind.options],
    ...[`${image.repository}@${image.digest}`, ...kind.command],
  ]);
  started(NAMES.gate, "gate", "0.1", "64m", 8_080, ["--volume", `${conf}:/etc/nginx/nginx.conf:ro`, GATEWAY]);
  const port = portOf(NAMES.server, kind.port);
  await (kind.before === undefined ? ready(port, kind.path) : ready(port, kind.before, "GET"));
  return serverOf(product, version, { user, password, token });
}

function serverOf(product: string, version: string, signIn: Pick<Server, "user" | "password" | "token">): Server {
  const { port, path, timeout } = KINDS[product] as Kind;
  const address = docker([
    ...["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", NAMES.gate],
  ]).trim();
  return {
    product,
    version,
    port: portOf(NAMES.server, port),
    gate: portOf(NAMES.gate, 8_080),
    path,
    timeout: timeout === null ? null : timeout(3),
    container: NAMES.server,
    gateway: NAMES.gate,
    called: `http://${address}:8080/called/`,
    ...signIn,
  };
}

/** Starts the server anew, so that no query of before is still at work; its port is another one then. */
export async function restarted(server: Server): Promise<Server> {
  docker(["restart", "-t", "5", NAMES.server]);
  const { product, version, user, password, token } = server;
  const next = serverOf(product, version, { user, password, token });
  await ready(next.port, next.path);
  return next;
}

/** Runs SQL in Virtuoso, whose loader is a procedure of its own. */
export const isql = (text: string): string =>
  docker(["exec", "--interactive", NAMES.server, "isql", "1111", "dba", DBA, "VERBOSE=OFF", "ERRORS=STDOUT"], text);
