/**
 * The live check's servers: QuestDB of each version the manifest names, by its image's digest, one after the other,
 * within 2 CPUs and 3 GB, on a port Docker chooses on this machine alone. `stopServer` removes it with its volume.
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
const NAME = process.env.LIBREDB_LIVE_QUESTDB_NAME ?? "libredb-questdb-live";
const START_TIMEOUT_MS = 90_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start does.
  }
}

/** Starts a server with a password of this run alone, which is printed nowhere. */
export async function startServer(version: string): Promise<Server> {
  stopServer();
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of QuestDB ${version}`);
  const [user, password] = ["studio", randomBytes(18).toString("base64url")];
  execFileSync("docker", [
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "3g", "-p", "127.0.0.1::9000"],
    ...["-e", `QDB_HTTP_USER=${user}`, "-e", `QDB_HTTP_PASSWORD=${password}`, "-e", "QDB_TELEMETRY_ENABLED=false"],
    `${image.repository}@${image.digest}`,
  ]);
  const ports = execFileSync("docker", ["port", NAME, "9000/tcp"], { encoding: "utf8" });
  const port = Number(/:(\d+)\s/.exec(ports)?.[1]);
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const up = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(2_000) }).then(
      ({ status }) => status === 204,
      () => false,
    );
    if (up) return { version, port, user, password };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(300);
  }
  throw new Error(`QuestDB was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One statement of the check's own, which fills the server: the package under test writes nothing by itself. */
export async function ask({ port, user, password }: Server, query: string, path = "/exec"): Promise<Asked> {
  const url = `http://127.0.0.1:${port}${path}?${new URLSearchParams({ query }).toString()}`;
  const response = await fetch(url, { headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` } });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, query: string): Promise<string> {
  const { status, text } = await ask(server, query);
  if (status !== 200) throw new Error(`${query} on ${server.version} answered ${status}: ${text.slice(0, 300)}`);
  return text;
}
