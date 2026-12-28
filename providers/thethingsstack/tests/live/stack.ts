/**
 * The live check's server: The Things Stack with its database and its cache, each an image pinned by digest, in
 * containers of this check's own names on a network of their own, with ports that Docker chooses on this machine alone.
 * Everything it starts is removed by `stop`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

const [TESTED] = manifest.compatibility[0]?.tested ?? [];
if (TESTED === undefined) throw new Error("the manifest names no tested image");
const STACK_IMAGE = `${TESTED.image.repository}@${TESTED.image.digest}`;
const POSTGRES_IMAGE = "postgres@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325";
const REDIS_IMAGE = "redis@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_THETHINGSSTACK_PREFIX ?? "libredb-thethingsstack-live";
const NETWORK = `${PREFIX}-net`;
const CONTAINERS = ["stack", "redis", "pg", "init"].map((name) => `${PREFIX}-${name}`);
const START_TIMEOUT_MS = 120_000;

const OPENSSL_CONFIG = `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, DNS:${PREFIX}-stack, IP:127.0.0.1
`;

export interface Stack {
  readonly httpPort: number;
  readonly httpsPort: number;
  readonly udpPort: number;
  /** The authority that signed the server's certificate, and one that signed nothing. */
  readonly ca: string;
  readonly otherCa: string;
  /** An administrator's API key with every right. */
  readonly bootstrapKey: string;
}

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

function quietly(...args: string[]): void {
  try {
    execFileSync("docker", args, { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

/** Removes every container and the network of this check. */
export function stopStack(): void {
  for (const name of CONTAINERS) quietly("rm", "--force", "--volumes", name);
  quietly("network", "rm", NETWORK);
}

/** An authority, another one, and the server's certificate, in `dir`. */
function makeCertificates(dir: string): { readonly ca: string; readonly otherCa: string } {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "openssl.cnf"), OPENSSL_CONFIG);
  const request = ["req", "-config", "openssl.cnf", "-newkey", "rsa:2048", "-nodes"];
  for (const name of ["ca", "other"]) {
    const files = ["-keyout", `${name}.key`, "-out", `${name}.pem`];
    openssl(...request, "-x509", "-days", "2", "-subj", `/CN=fixture ${name}`, "-extensions", "ca", ...files);
  }
  openssl(...request, "-subj", "/CN=localhost", "-keyout", "key.pem", "-out", "server.csr");
  const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2"];
  const extensions = ["-extfile", "openssl.cnf", "-extensions", "server"];
  openssl("x509", "-req", "-in", "server.csr", ...signed, ...extensions, "-out", "cert.pem");
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return { ca: read("ca.pem"), otherCa: read("other.pem") };
}

async function until(what: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    if (await ready()) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`${what} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

function answers(...command: string[]): boolean {
  try {
    execFileSync("docker", ["exec", ...command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function startStack(): Promise<Stack> {
  stopStack();
  const dir = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
  try {
    const { ca, otherCa } = makeCertificates(dir);
    // The server runs as a user of its own, so it gets a directory that holds only what it reads.
    const mounted = join(dir, "tls");
    mkdirSync(mounted);
    for (const name of ["ca.pem", "cert.pem", "key.pem"]) {
      cpSync(join(dir, name), join(mounted, name));
      chmodSync(join(mounted, name), 0o644);
    }
    chmodSync(mounted, 0o755);
    chmodSync(dir, 0o755);

    docker("network", "create", NETWORK);
    const small = (name: string, cpus: string, memory: string) => [
      "run",
      "--detach",
      "--name",
      `${PREFIX}-${name}`,
      "--network",
      NETWORK,
      "--cpus",
      cpus,
      "--memory",
      memory,
    ];
    const database = ["POSTGRES_USER=root", "POSTGRES_PASSWORD=root", "POSTGRES_DB=tts"].flatMap((each) => [
      "-e",
      each,
    ]);
    docker(...small("pg", "0.3", "512m"), ...database, POSTGRES_IMAGE);
    docker(...small("redis", "0.2", "256m"), REDIS_IMAGE);
    await until("the database", () =>
      answers(`${PREFIX}-pg`, "pg_isready", "-h", "127.0.0.1", "-U", "root", "-d", "tts"),
    );

    const settings = [
      `TTN_LW_IS_DATABASE_URI=postgres://root:root@${PREFIX}-pg:5432/tts?sslmode=disable`,
      `TTN_LW_REDIS_ADDRESS=${PREFIX}-redis:6379`,
      // With its cache service the server keeps the counters of a gateway that is gone, for two days by default.
      "TTN_LW_CACHE_SERVICE=redis",
      "TTN_LW_GS_UDP_CONNECTION_EXPIRES=10s",
      // It stores them every 30 seconds by default, so a shorter connection would leave none.
      "TTN_LW_GS_UPDATE_CONNECTION_STATS_DEBOUNCE_TIME=1s",
      "TTN_LW_BLOB_LOCAL_DIRECTORY=/tmp/blob",
      "TTN_LW_TLS_SOURCE=file",
      "TTN_LW_TLS_ROOT_CA=/tls/ca.pem",
      "TTN_LW_TLS_CERTIFICATE=/tls/cert.pem",
      "TTN_LW_TLS_KEY=/tls/key.pem",
    ].flatMap((each) => ["-e", each]);
    const common = ["--network", NETWORK, "--cpus", "1", "--memory", "2g", ...settings, "-v", `${mounted}:/tls:ro`];
    // The server writes what it made to its log, on standard error; both are read, since the key is on one of them.
    const once = (...command: string[]): string =>
      docker(
        "run",
        "--rm",
        "--name",
        `${PREFIX}-init`,
        ...common,
        "--entrypoint",
        "sh",
        STACK_IMAGE,
        "-c",
        `${command.join(" ")} 2>&1`,
      );
    once("ttn-lw-stack", "is-db", "migrate");
    once("ttn-lw-stack is-db create-admin-user --id admin --email admin@example.com --password Fixture-admin-1");
    const made = once("ttn-lw-stack is-db create-user-api-key --user-id admin --name bootstrap");
    const bootstrapKey = /NNSXS\.[A-Z0-9]{39}\.[A-Z0-9]{52}/.exec(made)?.[0];
    if (bootstrapKey === undefined) throw new Error("the server made no API key");

    const published = ["1885", "8885", "1700/udp"].flatMap((port) => ["-p", `127.0.0.1::${port}`]);
    docker(
      "run",
      "--detach",
      "--name",
      `${PREFIX}-stack`,
      ...common,
      ...published,
      STACK_IMAGE,
      "ttn-lw-stack",
      "start",
    );
    const portOf = (port: string) => Number(/:(\d+)\s/.exec(docker("port", `${PREFIX}-stack`, port))?.[1]);
    const httpPort = portOf("1885/tcp");
    await until("The Things Stack", () =>
      fetch(`http://127.0.0.1:${httpPort}/healthz`).then(
        ({ ok }) => ok,
        () => false,
      ),
    );
    return { httpPort, httpsPort: portOf("8885/tcp"), udpPort: portOf("1700/udp"), ca, otherCa, bootstrapKey };
  } finally {
    // The running server has read its certificate, and keeps the mount's content open.
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An API key of a user who is no administrator, made by the server's own command. */
export function makeUserKey(user: string): string {
  const command = `ttn-lw-stack is-db create-user-api-key --user-id ${user} --name bootstrap 2>&1`;
  const key = /NNSXS\.[A-Z0-9]{39}\.[A-Z0-9]{52}/.exec(docker("exec", `${PREFIX}-stack`, "sh", "-c", command))?.[0];
  if (key === undefined) throw new Error("the server made no user's API key");
  return key;
}
