/**
 * The live check's servers: each tested version of Meilisearch with a master key, with TLS, and without a key, in a
 * container of this check's own name with a port that Docker chooses on this machine alone. One runs at a time, its
 * telemetry is off before its first start, and it resolves no name. `stopServer` removes it, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { makeTlsMaterial } from "../helpers/tls-material";

export type Mode = "keyed" | "tls" | "open";

export interface Server {
  readonly version: string;
  readonly mode: Mode;
  readonly port: number;
  /** The master key, made for this run, or an empty text for a server without one. */
  readonly master: string;
  /** The authority that signed the server's certificate, where it has one. */
  readonly ca?: string;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_MEILISEARCH_CONTAINER ?? "libredb-meilisearch-live";
const START_TIMEOUT_MS = 60_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });
let certificates: string | undefined;

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
  if (certificates !== undefined) rmSync(certificates, { recursive: true, force: true });
  certificates = undefined;
}

export interface Asked {
  readonly method?: string;
  readonly body?: unknown;
  readonly key?: string;
}

/** Asks the server, signed in with its master key unless another one is named. */
export function ask({ port, master, ca }: Server, path: string, { method, body, key = master }: Asked = {}) {
  return fetch(`${ca === undefined ? "http" : "https"}://127.0.0.1:${port}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(key === "" ? {} : { authorization: `Bearer ${key}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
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

/** Sends a write and waits until its task has succeeded. */
export async function done(server: Server, path: string, asked: Asked): Promise<void> {
  const { taskUid } = await must(server, path, asked);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one look after another, until the task is over.
    const task = await must(server, `/tasks/${taskUid}`);
    if (task.status === "succeeded") return;
    if (task.status === "failed" || task.status === "canceled") throw new Error(`${path}: ${JSON.stringify(task)}`);
    // oxlint-disable-next-line no-await-in-loop -- the pause between two looks.
    await pause(20);
  }
}

/** The container's arguments for a certificate of the check's own, which the server reads from a folder. */
function certificate(): { readonly args: readonly string[]; readonly ca: string } {
  const { ca, server } = makeTlsMaterial();
  certificates = mkdtempSync(join(tmpdir(), "meilisearch-live-tls-"));
  chmodSync(certificates, 0o755);
  writeFileSync(join(certificates, "cert.pem"), server.cert);
  writeFileSync(join(certificates, "key.pem"), server.key);
  const files = ["--env", "MEILI_SSL_CERT_PATH=/tls/cert.pem", "--env", "MEILI_SSL_KEY_PATH=/tls/key.pem"];
  return { args: ["--volume", `${certificates}:/tls:ro`, ...files], ca };
}

export async function startServer(version: string, mode: Mode): Promise<Server> {
  stopServer();
  const image = tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of Meilisearch ${version}`);
  const master = mode === "open" ? "" : randomBytes(24).toString("hex");
  const tls = mode === "tls" ? certificate() : undefined;
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--cpus", "2", "--memory", "3g", "--dns", "127.0.0.1"],
    ...["--publish", "127.0.0.1::7700", "--env", "MEILI_NO_ANALYTICS=true"],
    ...(master === "" ? [] : ["--env", `MEILI_MASTER_KEY=${master}`]),
    ...(tls?.args ?? []),
    `${image.repository}@${image.digest}`,
  );
  const port = Number(/:(\d+)\s/.exec(docker("port", CONTAINER, "7700/tcp"))?.[1]);
  const server = { version, mode, port, master, ...(tls === undefined ? {} : { ca: tls.ca }) };
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const ready = await ask(server, "/health").then(
      ({ ok }) => ok,
      () => false,
    );
    if (ready) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(200);
  }
  throw new Error(`Meilisearch ${version} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}
