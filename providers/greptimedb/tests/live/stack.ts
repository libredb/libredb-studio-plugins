/**
 * The live check's servers: GreptimeDB of each version the manifest names, by its image's digest, one after the other,
 * within 1 CPU and 2 GB, on a port Docker chooses on this machine alone. `stopServer` removes it with its volume.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Server extends SignIn {
  readonly version: string;
  readonly port: number;
  /** A user the server lets read and nothing else. */
  readonly reader: SignIn;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_GREPTIMEDB_NAME ?? "libredb-greptimedb-live";
const START_TIMEOUT_MS = 90_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];

/** The versions the manifest states as measured, or the one GREPTIMEDB_LIVE_VERSION names. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version).filter(
  (version) => version === (process.env.GREPTIMEDB_LIVE_VERSION ?? version),
);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start does.
  }
}

/** A password of this run alone, which is printed nowhere. The server's list of users is divided by commas. */
const newPassword = (): string => randomBytes(18).toString("base64url");

export async function startServer(version: string): Promise<Server> {
  stopServer();
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of GreptimeDB ${version}`);
  const admin = { user: "studio", password: newPassword() };
  const reader = { user: "reader", password: newPassword() };
  execFileSync("docker", [
    ...["run", "--detach", "--name", NAME, "--cpus", "1", "--memory", "2g", "-p", "127.0.0.1::4000"],
    ...["-e", "GREPTIMEDB_STANDALONE__ENABLE_TELEMETRY=false", `${image.repository}@${image.digest}`],
    ...["standalone", "start", "--http-addr", "0.0.0.0:4000", "--user-provider"],
    `static_user_provider:cmd:${admin.user}=${admin.password},${reader.user}:ro=${reader.password}`,
  ]);
  const ports = execFileSync("docker", ["port", NAME, "4000/tcp"], { encoding: "utf8" });
  const port = Number(/:(\d+)\s/.exec(ports)?.[1]);
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then(
      ({ status }) => status === 200,
      () => false,
    );
    if (up) return { version, port, ...admin, reader };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(300);
  }
  throw new Error(`GreptimeDB was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One statement of the check's own, which fills the server: the package under test writes nothing by itself. */
async function ask({ port, user, password }: Server, sql: string, database = "public"): Promise<Asked> {
  const url = `http://127.0.0.1:${port}/v1/sql?${new URLSearchParams({ db: database }).toString()}`;
  const headers = { authorization: `Basic ${btoa(`${user}:${password}`)}` };
  const response = await fetch(url, { method: "POST", headers, body: new URLSearchParams({ sql }) });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, sql: string, database?: string): Promise<string> {
  const { status, text } = await ask(server, sql, database);
  if (status !== 200) throw new Error(`${sql} on ${server.version} answered ${status}: ${text.slice(0, 300)}`);
  return text;
}
