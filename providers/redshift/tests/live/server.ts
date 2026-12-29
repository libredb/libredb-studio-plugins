/** PostgreSQL in a container of the live check's own, with a certificate made for the run. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfSignedPair } from "../helpers/self-signed";

const IMAGE = "postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94";
const NAME = `${process.env.LIBREDB_LIVE_REDSHIFT_PREFIX ?? "libredb-redshift-live"}-${process.pid}`;
const START_MS = 60_000;
export const PASSWORD = "a-password-of-the-check";

/** One user for each way a server can ask for the password. */
const USERS = `
SET password_encryption = 'md5';
CREATE USER hashed PASSWORD '${PASSWORD}' SUPERUSER;
CREATE USER clear PASSWORD '${PASSWORD}';
SET password_encryption = 'scram-sha-256';
CREATE USER scram PASSWORD '${PASSWORD}';
`;
const RULES = `
local all postgres trust
hostssl all hashed all md5
hostssl all clear all password
hostssl all scram all scram-sha-256
`;
/** The key has to be the server's own file, and a mounted one is not. */
const START =
  "cp /made/key.pem /made/cert.pem /made/hba.conf /tmp/ && chown postgres /tmp/*.pem /tmp/hba.conf && chmod 600 /tmp/key.pem && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/cert.pem -c ssl_key_file=/tmp/key.pem -c hba_file=/tmp/hba.conf";

export interface LiveServer {
  readonly port: number;
  readonly certificate: string;
}

function docker(...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.toString().slice(0, 1_000)}`);
  return stdout.toString();
}

let directory: string | undefined;

export async function startServer(): Promise<LiveServer> {
  directory = mkdtempSync(join(tmpdir(), "redshift-live-"));
  const { cert, key } = selfSignedPair();
  const files = { "cert.pem": cert, "key.pem": key, "users.sql": USERS, "hba.conf": RULES };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text, { mode: 0o644 });
  Bun.spawnSync(["chmod", "755", directory]);
  const limits = ["--cpus", "2", "--memory", "2g", "--memory-swap", "2g"];
  const volumes = [
    "-v",
    `${directory}:/made:ro`,
    "-v",
    `${directory}/users.sql:/docker-entrypoint-initdb.d/users.sql:ro`,
  ];
  const settings = ["-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_DB=dev", "--entrypoint", "sh"];
  docker("run", "-d", "--name", NAME, ...limits, "-p", "127.0.0.1::5432", ...volumes, ...settings, IMAGE, "-c", START);
  const until = performance.now() + START_MS;
  // The image's own start-up runs a first server that listens on no port.
  const ready = ["exec", NAME, "pg_isready", "-q", "-h", "127.0.0.1"];
  while (Bun.spawnSync(["docker", ...ready]).exitCode !== 0) {
    if (performance.now() > until) throw new Error(`The server did not start: ${docker("logs", NAME)}`);
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await Bun.sleep(200);
  }
  const port = Number(docker("port", NAME, "5432/tcp").trim().split(":").at(-1));
  return { port, certificate: cert };
}

/** Removes the container and the key. */
export function stopServer(): void {
  Bun.spawnSync(["docker", "rm", "-f", "-v", NAME]);
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
}
