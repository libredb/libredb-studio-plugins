/**
 * The live check's servers: Chroma of each release the manifest names, by its image's digest, one after the other,
 * within one CPU and 2 GB, on a network without a way out and with a port that Docker chooses on this machine alone.
 * `stopServer` removes the container and the network, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Server {
  readonly version: string;
  readonly port: number;
}

/** Another prefix lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_CHROMADB_PREFIX ?? "libredb-chromadb-live";
const START_TIMEOUT_MS = 60_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

const TESTED = manifest.compatibility[0]?.tested ?? [];
/** The releases the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

export function stopServer(): void {
  for (const removal of [
    ["rm", "--force", "--volumes", NAME],
    ["network", "rm", NAME],
  ]) {
    try {
      execFileSync("docker", removal, { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start and a second stop do.
    }
  }
}

export async function startServer(version: string): Promise<Server> {
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of Chroma ${version}`);
  stopServer();
  docker("network", "create", "-o", "com.docker.network.bridge.enable_ip_masquerade=false", NAME);
  docker(
    ...["run", "--detach", "--name", NAME, "--network", NAME, "--cpus", "1", "--memory", "2g", "--memory-swap", "2g"],
    ...["-p", "127.0.0.1::8000", `${image.repository}@${image.digest}`],
  );
  const server = { version, port: Number(/:(\d+)\s/.exec(docker("port", NAME, "8000/tcp"))?.[1]) };
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const status = await ask(server, "GET /api/v2/healthcheck").then(
      (answer) => answer.status,
      () => 0,
    );
    if (status === 200) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Chroma was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One request with any method and address: the check makes collections and databases, which the package does not. */
export async function ask({ port }: Server, target: string, body?: unknown): Promise<Asked> {
  const [method = "", path = ""] = target.split(" ", 2);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a request that has to succeed. */
export async function must(server: Server, target: string, body?: unknown): Promise<unknown> {
  const { status, text } = await ask(server, target, body);
  if (status < 200 || status > 201) throw new Error(`${target} on ${server.version} answered ${status}: ${text}`);
  return JSON.parse(text);
}
