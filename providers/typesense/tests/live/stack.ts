/**
 * The live check's servers: each tested version of Typesense as one node, with TLS, with a smaller page of hits, and as
 * three nodes of a cluster, in containers of this check's own name with ports that Docker chooses on this machine
 * alone. They resolve no name, so nothing they are told to reach is reached. `stopServer` removes them, also after a
 * failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { makeTlsMaterial } from "../helpers/tls-material";

export type Mode = "keyed" | "tls" | "small" | "cluster";

export interface Server {
  readonly version: string;
  readonly mode: Mode;
  readonly port: number;
  /** The bootstrap key, made for this run. */
  readonly admin: string;
  /** The authority that signed the server's certificate, where it has one. */
  readonly ca?: string;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_TYPESENSE_CONTAINER ?? "libredb-typesense-live";
export const NODES = [CONTAINER, `${CONTAINER}-2`, `${CONTAINER}-3`] as const;
const NETWORK = `${CONTAINER}-network`;
/** The image the service in the place of a model runs in. Without it on the machine that check is left out. */
const NODE_IMAGE = process.env.LIBREDB_LIVE_NODE_IMAGE ?? "node:24-alpine";
export const LISTENER = `${CONTAINER}-listener`;
const SUBNET = "172.31.99";
/** The most hits of one search on the server that gives fewer. */
const SMALL_PAGE = 100;
const START_TIMEOUT_MS = 60_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });
/** The folder with the files the servers read. */
let folder: string | undefined;

function scratch(): string {
  folder = mkdtempSync(join(tmpdir(), "typesense-live-"));
  chmodSync(folder, 0o755);
  return folder;
}

/** Runs docker for what may not be there, which a first start and a second stop find so. */
function removing(...args: string[]): void {
  try {
    execFileSync("docker", args, { stdio: "ignore" });
  } catch {
    // It was not there.
  }
}

export function stopServer(): void {
  for (const name of [LISTENER, ...NODES]) removing("rm", "--force", "--volumes", name);
  removing("network", "rm", NETWORK);
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
}

export interface Asked {
  readonly method?: string;
  readonly body?: unknown;
  readonly key?: string;
}

/** Asks the server, signed in with its bootstrap key unless another one is named. */
export function ask({ port, admin, ca }: Server, path: string, { method, body, key = admin }: Asked = {}) {
  return fetch(`${ca === undefined ? "http" : "https"}://127.0.0.1:${port}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: key === "" ? {} : { "x-typesense-api-key": key },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    ...(ca === undefined ? {} : { tls: { ca } }),
    signal: AbortSignal.timeout(60_000),
  });
}

/** The answer of a request that has to succeed. */
// oxlint-disable-next-line typescript/no-explicit-any -- the caller knows what it asked for.
export async function must(server: Server, path: string, asked?: Asked): Promise<any> {
  const response = await ask(server, path, asked);
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the node has `count` documents in `collection`: a node of a cluster has them after the leader. */
export async function hasDocuments(server: Server, collection: string, count: number): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- asked again only after they were not all there.
  while ((await must(server, `/collections/${collection}`)).num_documents < count) await pause(100);
}

/** The arguments for a certificate of the check's own, which the server reads from a folder. */
function certificate(): { readonly mount: readonly string[]; readonly flags: readonly string[]; readonly ca: string } {
  const { ca, server } = makeTlsMaterial();
  const files = scratch();
  writeFileSync(join(files, "cert.pem"), server.cert);
  writeFileSync(join(files, "key.pem"), server.key);
  return {
    mount: ["--volume", `${files}:/tls:ro`],
    flags: ["--ssl-certificate=/tls/cert.pem", "--ssl-certificate-key=/tls/key.pem"],
    ca,
  };
}

/** Starts one node, and answers the port it listens on. */
function startNode(name: string, image: string, options: readonly string[], flags: readonly string[]): number {
  docker(
    ...["run", "--detach", "--name", name, "--cpus", "0.8", "--memory", "1500m", "--dns", "127.0.0.1"],
    ...["--tmpfs", "/data", "--tmpfs", "/analytics", "--publish", "127.0.0.1::8108", ...options],
    ...[image, "--data-dir=/data", "--enable-search-analytics=true", "--analytics-dir=/analytics", ...flags],
  );
  return Number(/:(\d+)\s/.exec(docker("port", name, "8108/tcp"))?.[1]);
}

/** Starts three nodes on a network of their own, and answers their ports. */
function startCluster(image: string, flags: readonly string[]): readonly number[] {
  docker("network", "create", "--subnet", `${SUBNET}.0/28`, NETWORK);
  const addresses = NODES.map((_, at) => `${SUBNET}.${2 + at}`);
  const files = scratch();
  writeFileSync(join(files, "nodes"), addresses.map((address) => `${address}:8107:8108`).join(","));
  return NODES.map((name, at) => {
    const address = addresses[at] as string;
    const options = ["--network", NETWORK, "--ip", address, "--volume", `${files}:/cluster:ro`];
    return startNode(name, image, options, [...flags, "--nodes=/cluster/nodes", `--peering-address=${address}`]);
  });
}

/** The service a model is asked at, inside the server's own network, where it keeps what it was sent. */
export function startListener(): boolean {
  try {
    docker("image", "inspect", NODE_IMAGE);
  } catch {
    return false;
  }
  docker(
    ...["run", "--detach", "--name", LISTENER, "--network", `container:${CONTAINER}`, "--memory", "200m"],
    ...["--volume", `${join(import.meta.dir, "listener.mjs")}:/listener.mjs:ro`, NODE_IMAGE, "node", "/listener.mjs"],
  );
  return true;
}

export async function startServer(version: string, mode: Mode): Promise<Server> {
  stopServer();
  const image = tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of Typesense ${version}`);
  const admin = randomBytes(24).toString("hex");
  const reference = `${image.repository}@${image.digest}`;
  const tls = mode === "tls" ? certificate() : undefined;
  const flags = [
    `--api-key=${admin}`,
    ...(mode === "small" ? [`--max-per-page=${SMALL_PAGE}`] : []),
    ...(tls?.flags ?? []),
  ];
  const ports =
    mode === "cluster" ? startCluster(reference, flags) : [startNode(CONTAINER, reference, tls?.mount ?? [], flags)];
  const ca = tls?.ca;
  const [port = 0] = ports;
  const server = { version, mode, port, admin, ...(ca === undefined ? {} : { ca }) };
  const end = Date.now() + START_TIMEOUT_MS;
  // The nodes of a cluster are ready and not ready again until they have chosen a leader.
  const enough = mode === "cluster" ? 15 : 1;
  let times = 0;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const ready = await ask(server, "/health").then(
      ({ ok }) => ok,
      () => false,
    );
    times = ready ? times + 1 : 0;
    if (times >= enough) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(200);
  }
  throw new Error(`Typesense ${version} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}
