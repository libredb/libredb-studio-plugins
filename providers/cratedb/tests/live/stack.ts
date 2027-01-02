/**
 * The live check's servers: CrateDB of each version the manifest names, by its image's digest, one after the other,
 * each within 3 GB, on ports Docker chooses on this machine alone and without a way to the internet. A server alone
 * asks every user but its superuser for a password; a pair of nodes asks nobody. `stopServers` removes them all.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Server {
  readonly version: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_CRATEDB_NAME ?? "libredb-cratedb-live";
const START_TIMEOUT_MS = 90_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Ends the second node of a pair, so the shards on it are away. */
export const stopSecondNode = (): string => docker("kill", `${NAME}-b`);

export function stopServers(): void {
  for (const name of [NAME, `${NAME}-b`]) {
    try {
      docker("rm", "--force", "--volumes", name);
    } catch {
      // Removing what is not there is what a first start does.
    }
  }
}

function start(name: string, version: string, heap: string, flags: readonly string[]): number {
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of CrateDB ${version}`);
  docker(
    ...["run", "--detach", "--name", name, "--cpus", "2", "--memory", "3g", "--dns", "127.0.0.1"],
    ...["-e", `CRATE_HEAP_SIZE=${heap}`, "-p", "127.0.0.1::4200", `${image.repository}@${image.digest}`],
    ...["crate", ...flags.map((flag) => `-C${flag}`)],
  );
  return Number(/:(\d+)\s/.exec(docker("port", name, "4200/tcp"))?.[1]);
}

async function ready(server: Server, nodes: number): Promise<Server> {
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const up = await ask(server, "select count(*) from sys.nodes").then(
      ({ status, text }) => status === 200 && text.includes(`[[${nodes}]]`),
      () => false,
    );
    if (up) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(300);
  }
  throw new Error(`CrateDB was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Starts a server whose users sign in with a password of this run alone, which is printed nowhere. */
export async function startServer(version: string): Promise<Server> {
  stopServers();
  const port = start(NAME, version, "1g", [
    ...["discovery.type=single-node", "auth.host_based.enabled=true"],
    ...["auth.host_based.config.0.user=crate", "auth.host_based.config.0.method=trust"],
    "auth.host_based.config.99.method=password",
  ]);
  return ready({ version, port, user: "studio", password: randomBytes(18).toString("base64url") }, 1);
}

/** Starts two nodes of one cluster, the second without a say in who leads it, so the first goes on without it. */
export async function startPair(version: string): Promise<Server> {
  stopServers();
  const disk = ["low=97%", "high=98%", "flood_stage=99%"].map(
    (mark) => `cluster.routing.allocation.disk.watermark.${mark}`,
  );
  const shared = ["cluster.initial_master_nodes=a", ...disk];
  const port = start(NAME, version, "600m", ["node.name=a", "discovery.seed_hosts=127.0.0.1", ...shared]);
  const address = docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", NAME).trim();
  start(`${NAME}-b`, version, "600m", [
    "node.name=b",
    "node.master=false",
    `discovery.seed_hosts=${address}`,
    ...shared,
  ]);
  return ready({ version, port, user: "crate", password: "" }, 2);
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One statement of the check's own as the superuser, which fills the server: the package writes nothing by itself. */
async function ask({ port }: Pick<Server, "port">, stmt: string, args?: readonly unknown[]): Promise<Asked> {
  const response = await fetch(`http://127.0.0.1:${port}/_sql?types`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Basic ${btoa("crate:")}` },
    body: JSON.stringify({ stmt, args }),
  });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, stmt: string): Promise<void> {
  const { status, text } = await ask(server, stmt);
  if (status !== 200) throw new Error(`${stmt} on ${server.version} answered ${status}: ${text.slice(0, 300)}`);
}
