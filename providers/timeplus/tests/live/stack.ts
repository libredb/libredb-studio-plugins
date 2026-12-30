/**
 * The live check's servers: Proton of each version the manifest names, by its image's digest, one after the other,
 * within 1 CPU and 2 GB, on ports Docker chooses on this machine alone. `stopServer` removes it with its volumes.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Server extends SignIn {
  readonly version: string;
  /** The port that reads what is stored, and the one on which a read waits for new rows unless it is told otherwise. */
  readonly port: number;
  readonly streamingPort: number;
  readonly nativePort: number;
  /** A user that may change no setting, and one that may change them and write nothing. */
  readonly bare: SignIn;
  readonly reader: SignIn;
}

export interface TlsFiles {
  readonly cert: string;
  readonly key: string;
  /** The authority that signed it. */
  readonly ca: string;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_TIMEPLUS_NAME ?? "libredb-timeplus-live";
const START_TIMEOUT_MS = 90_000;
const TESTED = manifest.compatibility[0]?.tested ?? [];
const CONFIG = "/etc/proton-server";

/** The server sets 2 GB of disk aside for the log of each stream, 33 GB in all, unless it is told not to. */
const DISK = `data:
  datastore:
    log:
      preallocate: false
      hard_state_ckpt_log_preallocate: false
      leader_epoch_index_log_preallocate: false
      timestamp_index_log_preallocate: false
      log_position_index_log_preallocate: false
`;

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start does.
  }
}

const signIn = (user: string): SignIn => ({ user, password: randomBytes(18).toString("base64url") });

const userOf = ({ user, password }: SignIn, profile: string): string =>
  `  ${user}:\n    password: '${password}'\n    networks: [{ip: '::/0'}]\n    profile: ${profile}\n    quota: default\n    default_database: default\n    access_management: ${profile === "default" ? 1 : 0}\n`;

/** Starts a server with passwords of this run alone, which are printed nowhere. */
export async function startServer(version: string, tls?: TlsFiles): Promise<Server> {
  stopServer();
  const image = TESTED.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no tested image of Proton ${version}`);
  const [admin, bare, reader] = [signIn("studio"), signIn("studio_bare"), signIn("studio_reader")];
  docker(
    ...["create", "--name", NAME, "--cpus", "1", "--memory", "2g"],
    ...["-p", "127.0.0.1::8123", "-p", "127.0.0.1::3218", "-p", "127.0.0.1::8463"],
    `${image.repository}@${image.digest}`,
  );
  const files = mkdtempSync(join(tmpdir(), "timeplus-live-files-"));
  try {
    const put = (name: string, text: string, to: string): void => {
      writeFileSync(join(files, name), text, { mode: 0o644 });
      docker("cp", join(files, name), `${NAME}:${CONFIG}/${to}`);
    };
    const users = `${userOf(admin, "default")}${userOf(bare, "readonly")}${userOf(reader, "reader")}`;
    put("studio.yaml", `users:\n${users}profiles:\n  reader:\n    readonly: 2\n`, "users.d/studio.yaml");
    put("disk.yaml", DISK, "config.d/disk.yaml");
    if (tls !== undefined) {
      put("studio.crt", tls.cert, "studio.crt");
      put("studio.key", tls.key, "studio.key");
      put(
        "tls.yaml",
        `node:\n  http: {is_tls_port: true}\nopenSSL:\n  server: {certificateFile: ${CONFIG}/studio.crt, privateKeyFile: ${CONFIG}/studio.key, dhParamsFile: ""}\n`,
        "config.d/tls.yaml",
      );
    }
  } finally {
    rmSync(files, { recursive: true, force: true });
  }
  docker("start", NAME);
  const portOf = (inside: number): number => Number(/:(\d+)\s/.exec(docker("port", NAME, `${inside}/tcp`))?.[1]);
  const server: Server = {
    ...{ version, ...admin, bare, reader },
    ...{ port: portOf(8123), streamingPort: portOf(3218), nativePort: portOf(8463) },
  };
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    if (await isUp(server, tls?.ca)) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(300);
  }
  throw new Error(`Proton was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

async function isUp(server: Server, ca?: string): Promise<boolean> {
  if (ca === undefined) {
    return ask(server, "SELECT 1").then(
      ({ status }) => status === 200,
      () => false,
    );
  }
  return fetch(`https://127.0.0.1:${server.streamingPort}/proton/ping`, {
    signal: AbortSignal.timeout(2_000),
    tls: { ca },
  }).then(
    () => true,
    () => false,
  );
}

interface Asked {
  readonly status: number;
  readonly text: string;
}

/** One statement of the check's own, which fills the server: the package under test writes nothing by itself. */
async function ask({ port, user, password }: Server, sql: string): Promise<Asked> {
  const response = await fetch(`http://127.0.0.1:${port}/?default_format=JSONCompact`, {
    method: "POST",
    body: sql,
    headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` },
    signal: AbortSignal.timeout(60_000),
  });
  return { status: response.status, text: await response.text() };
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, sql: string): Promise<string> {
  const { status, text } = await ask(server, sql);
  if (status !== 200) throw new Error(`${sql} on ${server.version} answered ${status}: ${text.slice(0, 300)}`);
  return text;
}
