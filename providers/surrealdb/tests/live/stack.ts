/**
 * The live check's servers: SurrealDB of each version the manifest names, by its image's digest, one after the other,
 * within 2 CPUs and 3 GB, in memory, on a port Docker chooses on this machine alone. Every capability is on, so that
 * what a read-only connection leaves alone is not held back by the server's settings. A second container answers HTTP
 * on 127.0.0.1:9999 of the server's own network and notes each request, so no text reaches an address outside of it.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Server {
  readonly version: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** The name of the server's container, whose processor time tells when it is at rest. */
  readonly container: string;
  /** The name of the listener's container, whose log holds one line for each request. */
  readonly listener: string;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_SURREALDB_NAME ?? "libredb-surrealdb-live";
const LISTENER = `${NAME}-listener`;
const LISTENER_IMAGE = "node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f";
const LISTENS =
  'require("http").createServer((q,s)=>{console.log("REQUEST",q.method,q.url);s.end("{}")}).listen(9999,"127.0.0.1")';
const START_TIMEOUT_MS = 60_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function stopServer(): void {
  for (const name of [LISTENER, NAME]) {
    try {
      execFileSync("docker", ["rm", "--force", "--volumes", name], { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start does.
    }
  }
}

/** Starts a server with a password of this run alone, which is printed nowhere; with `tls`, a folder, over TLS. */
export async function startServer(version: string, { tls }: { readonly tls?: string } = {}): Promise<Server> {
  stopServer();
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of SurrealDB ${version}`);
  const [user, password] = ["studio", randomBytes(18).toString("base64url")];
  execFileSync("docker", [
    ...["run", "--detach", "--name", NAME, "--cpus", "1.8", "--memory", "3g", "-p", "127.0.0.1::8000"],
    ...["-e", "SURREAL_ONLINE_VERSION_CHECK=false", "-e", "SURREAL_TELEMETRY_PROVIDER=none"],
    ...["-e", "SURREAL_CAPS_ALLOW_EXPERIMENTAL=*"],
    ...["-e", `SURREAL_USER=${user}`, "-e", `SURREAL_PASS=${password}`],
    ...(tls === undefined ? [] : ["-v", `${tls}:/tls:ro`]),
    `${image.repository}@${image.digest}`,
    ...["start", "--no-banner", "--log", "warn", "--allow-all"],
    ...(tls === undefined ? [] : ["--web-crt", "/tls/server.crt", "--web-key", "/tls/server.key"]),
    "memory",
  ]);
  const ports = execFileSync("docker", ["port", NAME, "8000/tcp"], { encoding: "utf8" });
  const port = Number(/:(\d+)\s/.exec(ports)?.[1]);
  const server = { version, port, user, password, container: NAME, listener: LISTENER };
  if (tls !== undefined) {
    // The checks of TLS dial it themselves, so all that is waited for is the port.
    await pause(3_000);
    return server;
  }
  execFileSync("docker", [
    ...["run", "--detach", "--name", LISTENER, "--network", `container:${NAME}`, "--cpus", "0.2", "--memory", "128m"],
    ...[LISTENER_IMAGE, "node", "-e", LISTENS],
  ]);
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then(
      ({ status }) => status === 200,
      () => false,
    );
    if (up) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(200);
  }
  throw new Error(`SurrealDB was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** Statements of the check's own, which fill the server: the package under test writes nothing by itself. */
export async function must({ port, user, password, version }: Server, text: string): Promise<unknown[]> {
  const response = await fetch(`http://127.0.0.1:${port}/sql`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${user}:${password}`)}`, accept: "application/json" },
    body: text,
  });
  const answer: unknown = await response.json();
  const failed = Array.isArray(answer)
    ? answer.filter((each: { readonly status?: string }) => each.status !== "OK")
    : [answer];
  if (failed.length > 0) throw new Error(`${version} answered ${JSON.stringify(failed).slice(0, 600)}`);
  return (answer as { readonly result: unknown }[]).map(({ result }) => result);
}
