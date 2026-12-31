/**
 * The live check's servers: Manticore of each version the manifest names, by its image's digest, one after the other,
 * within 2 CPUs and 2 GB, on a port Docker chooses on this machine alone, with telemetry off and no name server.
 * `stopServer` removes it with its volume.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface Server {
  readonly version: string;
  readonly port: number;
  /** The administrator's, where the server has users. */
  readonly signIn?: { readonly user: string; readonly password: string };
}

export interface Setup {
  readonly auth?: boolean;
  /** A folder with `server.pem` and `server.key`, for a server whose port takes TLS alone. */
  readonly tls?: string;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_MANTICORE_NAME ?? "libredb-manticore-live";
const START_TIMEOUT_MS = 60_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start does.
  }
}

const basic = ({ signIn }: Pick<Server, "signIn">): Record<string, string> =>
  signIn === undefined ? {} : { authorization: `Basic ${btoa(`${signIn.user}:${signIn.password}`)}` };

/** Asks again until `ready` says yes; `what` is told where it never does. */
async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    if (await ready().catch(() => false)) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(200);
  }
  throw new Error(`${what} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

export async function startServer(version: string, { auth = false, tls }: Setup = {}): Promise<Server> {
  stopServer();
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of Manticore ${version}`);
  execFileSync("docker", [
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "2g", "--dns", "127.0.0.1"],
    ...["-p", "127.0.0.1::9308", "-e", "TELEMETRY=0", "-e", "searchd_telemetry=0"],
    ...(auth ? ["-e", "searchd_auth=1"] : []),
    ...(tls === undefined
      ? []
      : [
          ...[
            "-v",
            `${tls}:/tls:ro`,
            "-e",
            "searchd_ssl_cert=/tls/server.pem",
            "-e",
            "searchd_ssl_key=/tls/server.key",
          ],
          ...["-e", "searchd_listen=127.0.0.1:9312|9308:https"],
        ]),
    `${image.repository}@${image.digest}`,
  ]);
  const ports = execFileSync("docker", ["port", NAME, "9308/tcp"], { encoding: "utf8" });
  const server = { version, port: Number(/:(\d+)\s/.exec(ports)?.[1]) };
  if (tls !== undefined) {
    await until("Manticore", async () =>
      execFileSync("docker", ["logs", NAME], { encoding: "utf8", stdio: "pipe" }).includes("accepting connections"),
    );
    return server;
  }
  const url = `http://127.0.0.1:${server.port}/`;
  if (!auth) {
    // Before its second process is there the server answers without naming it.
    await until("Manticore", async () => (await fetch(url)).headers.get("server")?.includes("buddy") === true);
    return server;
  }
  await until("Manticore", async () => (await fetch(url)).status === 401);
  // The password of this run alone, which is printed nowhere.
  const signIn = { user: "admin", password: `Live-${randomBytes(18).toString("base64url")}-7a` };
  const setUp = ["searchd", "--config", "/etc/manticoresearch/manticore.conf.sh", "--auth-non-interactive"];
  execFileSync("docker", ["exec", "--interactive", "--user", "manticore", NAME, ...setUp], {
    input: `${signIn.user}\n${signIn.password}\n${signIn.password}\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
  await until("The administrator", async () => (await ask({ ...server, signIn }, "SELECT 1")).status === 200);
  await until("Buddy", async () => (await ask({ ...server, signIn }, "SHOW VERSION")).status === 200);
  return { ...server, signIn };
}

export interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One statement of the check's own, which fills the server: the package under test writes nothing by itself. */
export async function ask(server: Server, query: string): Promise<Asked> {
  const response = await fetch(`http://127.0.0.1:${server.port}/sql?mode=raw`, {
    method: "POST",
    body: new URLSearchParams({ query }),
    headers: basic(server),
  });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, query: string): Promise<string> {
  const { status, text } = await ask(server, query);
  if (status !== 200 || text.startsWith("{")) {
    throw new Error(`${query.slice(0, 200)} on ${server.version} answered ${status}: ${text.slice(0, 300)}`);
  }
  return text;
}
