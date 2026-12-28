/**
 * The live check's servers: CouchDB of each version the manifest names, by its image's digest, as one node, and the
 * newest as three. Each runs in containers of this check's own name with ports that Docker chooses on this machine
 * alone, one stack after the other, within 2 CPUs and 3 GB. `stopServers` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Server {
  readonly version: string;
  readonly nodes: number;
  readonly port: number;
  readonly admin: SignIn;
}

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_COUCHDB_PREFIX ?? "libredb-couchdb-live";
const MAX_NODES = 3;
const START_TIMEOUT_MS = 60_000;
const container = (node: number): string => `${PREFIX}-${node}`;
const alias = (node: number): string => `n${node}.couch`;

/** Passwords of this run alone, which it prints nowhere. */
export const makePassword = (): string => randomBytes(18).toString("base64url");

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = (manifest.compatibility[0]?.tested ?? []).map(({ version }) => version);

function imageOf(version: string): string {
  const row = manifest.compatibility[0]?.tested.find((each) => each.version === version);
  if (row === undefined) throw new Error(`the manifest names no tested image of CouchDB ${version}`);
  return `${row.image.repository}@${row.image.digest}`;
}

export function stopServers(): void {
  const removals = [
    ["rm", "--force", "--volumes", ...Array.from({ length: MAX_NODES }, (_, node) => container(node + 1))],
    ["network", "rm", PREFIX],
  ];
  for (const removal of removals) {
    try {
      execFileSync("docker", removal, { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start and a second stop do.
    }
  }
}

/** Stops a node of the cluster as a failure would. */
export function stopNode(node: number): void {
  docker("stop", "--time", "2", container(node));
}

const portOf = (node: number): number => Number(/:(\d+)\s/.exec(docker("port", container(node), "5984/tcp"))?.[1]);

async function untilUp(port: number): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const up = await fetch(`http://127.0.0.1:${port}/_up`, { signal: AbortSignal.timeout(2_000) }).then(
      ({ status }) => status,
      () => 0,
    );
    // A node that is not yet joined to its cluster answers 404 there.
    if (up === 200 || up === 404) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`CouchDB was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One request with any method and address: the check makes databases, users and views, which the package does not. */
export async function ask(
  { port, admin }: Server,
  target: string,
  body?: unknown,
  as: SignIn | null = admin,
): Promise<Asked> {
  const [method = "", path = ""] = target.split(" ", 2);
  const headers = new Headers({ accept: "application/json", "content-type": "application/json" });
  if (as !== null) headers.set("authorization", `Basic ${btoa(`${as.user}:${as.password}`)}`);
  const sent = typeof body === "string" ? body : JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: sent }),
  });
  return { status: response.status, text: (await response.text()).trimEnd() };
}

/** `ask` for a request that has to succeed. */
export async function must(server: Server, target: string, body?: unknown): Promise<unknown> {
  const { status, text } = await ask(server, target, body);
  if (status < 200 || status > 202) throw new Error(`${target} on ${server.version} answered ${status}: ${text}`);
  return JSON.parse(text);
}

/** One node, or three joined into a cluster, with the system databases a single node is set up with. */
export async function startServer(version: string, nodes: 1 | 3): Promise<Server> {
  stopServers();
  const admin = { user: "admin", password: makePassword() };
  const [secret, cookie] = [makePassword(), makePassword()];
  const limits = nodes === 1 ? ["--cpus", "2", "--memory", "3g"] : ["--cpus", "0.66", "--memory", "1g"];
  docker("network", "create", PREFIX);
  for (let node = 1; node <= nodes; node += 1) {
    docker(
      ...["run", "--detach", "--name", container(node), ...limits, "-p", "127.0.0.1::5984"],
      ...["--network", PREFIX, "--network-alias", alias(node)],
      ...["-e", `COUCHDB_USER=${admin.user}`, "-e", `COUCHDB_PASSWORD=${admin.password}`],
      ...["-e", `COUCHDB_SECRET=${secret}`, "-e", `COUCHDB_ERLANG_COOKIE=${cookie}`, "-e", `NODENAME=${alias(node)}`],
      imageOf(version),
    );
  }
  const server: Server = { version, nodes, port: portOf(1), admin };
  await Promise.all(Array.from({ length: nodes }, (_, node) => untilUp(portOf(node + 1))));
  if (nodes === 1) {
    for (const name of ["_users", "_replicator", "_global_changes"]) {
      // oxlint-disable-next-line no-await-in-loop -- one database after the other.
      await must(server, `PUT /${name}`);
    }
    return server;
  }
  const signIn = { username: admin.user, password: admin.password, port: 5984 };
  for (const node of [2, 3]) {
    const host = alias(node);
    const remote = { remote_node: host, remote_current_user: admin.user, remote_current_password: admin.password };
    // oxlint-disable-next-line no-await-in-loop -- one node joins after the other.
    await must(server, "POST /_cluster_setup", {
      ...{ action: "enable_cluster", bind_address: "0.0.0.0", node_count: nodes },
      ...signIn,
      ...remote,
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await must(server, "POST /_cluster_setup", { action: "add_node", host, ...signIn });
  }
  await must(server, "POST /_cluster_setup", { action: "finish_cluster" });
  return server;
}
