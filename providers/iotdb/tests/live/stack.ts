/**
 * The live check's server: Apache IoTDB of each version the manifest names, from the official image whose digest the
 * manifest states, in the clear or with TLS that asks for a client certificate and a clock of nanoseconds. One server
 * at a time, within 2 CPUs and 4 GB, on a port that Docker chooses on this machine alone, and no name outside the
 * container can be looked up. `stopServer` removes it, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { type Dialect, readConnectionOptions } from "../../src/connection-options";
import { IotdbError } from "../../src/errors";
import { type Row, readerOf } from "../../src/reads";
import { openSession, type Session } from "../../src/session";
import { makeTlsMaterial, type TlsMaterial } from "../helpers/tls-material";

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Server {
  readonly version: string;
  readonly port: number;
  readonly admin: SignIn;
  /** The TLS settings each of its connections needs, where it has TLS. */
  readonly tls?: TlsSettings;
}

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_IOTDB_PREFIX ?? "libredb-iotdb-live";
const START_TIMEOUT_MS = 90_000;
/** What the server is delivered with; the seed changes it. */
export const DELIVERED: SignIn = { user: "root", password: "root" };

const TESTED = manifest.compatibility[0]!.tested;
/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = TESTED.map(({ version }) => version);
/** Whether a version has the table model. */
export const hasTables = (version: string): boolean =>
  manifest.compatibility[1]!.tested.some((each) => each.version === version);

/** A password of this run alone, which it prints nowhere. */
export const makePassword = (): string => `Aa1-${randomBytes(9).toString("hex")}`;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

let stores: string | undefined;

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
  if (stores !== undefined) rmSync(stores, { recursive: true, force: true });
  stores = undefined;
}

/** A session of the administrator that the check itself works with, beside the package's own. */
export function sessionTo(server: Server, dialect: Dialect): Promise<Session> {
  const engine = dialect === "tree" ? "iotdb" : "iotdbtable";
  const connection = { host: "127.0.0.1", port: server.port, ...server.admin };
  const options = readConnectionOptions({
    engine,
    connection,
    ...(server.tls === undefined ? {} : { tls: server.tls }),
  });
  return openSession(options, { lookup: () => lookup }, AbortSignal.timeout(60_000));
}

/** All rows of a statement that has to succeed, none for one that answers none. */
export async function must(session: Session, sql: string): Promise<readonly Row[]> {
  const answer = await session.statement(sql, { fetchSize: 1, timeoutMs: 120_000 });
  if (!("head" in answer)) return [];
  return (await readerOf(session, "ms", 120_000).whole(sql, 100_000)).rows;
}

/** Waits until the server signs somebody in and every node of it runs. */
async function untilUp(server: Server): Promise<void> {
  const until = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one question after the other until it answers.
      const session = await sessionTo(server, "tree");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const nodes = await must(session, "SHOW CLUSTER").finally(() =>
        session.end(new IotdbError("cancelled", "asked")),
      );
      if (nodes.length === 2 && nodes.every((node) => node.includes("Running"))) return;
    } catch {
      // Nothing listens yet, or one half of it is not up.
    }
    if (Date.now() > until) throw new Error(`IoTDB ${server.version} did not start: ${docker("logs", CONTAINER)}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Writes the server's key with its certificate where the container reads it. */
function writeStores({ ca, server }: TlsMaterial, password: string): string {
  const directory = mkdtempSync(join(tmpdir(), "iotdb-live-tls-"));
  writeFileSync(join(directory, "ca.pem"), ca);
  writeFileSync(join(directory, "server.pem"), `${server.cert}${server.key}`);
  const file = join(directory, "server.p12");
  execFileSync("openssl", [
    ...["pkcs12", "-export", "-name", "server", "-in", join(directory, "server.pem")],
    ...["-out", file, "-passout", `pass:${password}`],
  ]);
  // The server runs as a user of its own.
  execFileSync("chmod", ["-R", "a+rX", directory]);
  return directory;
}

/** Starts one version, still with the password it is delivered with. */
export async function startServer(version: string, secure: boolean): Promise<Server> {
  stopServer();
  const { image } = TESTED.find((each) => each.version === version)!;
  const settings = ["dn_rpc_address=0.0.0.0", "wal_buffer_size_in_byte=4194304"];
  const steps = ["sed -i 's/^MEMORY_SIZE=.*/MEMORY_SIZE=2400M/' /iotdb/conf/*-env.sh"];
  const volumes: string[] = [];
  let tls: TlsSettings | undefined;
  if (secure) {
    const material = makeTlsMaterial();
    const password = makePassword();
    stores = writeStores(material, password);
    volumes.push("-v", `${stores}:/tls:ro`);
    steps.push(
      `keytool -importcert -noprompt -alias ca -file /tls/ca.pem -keystore /tmp/trust.p12 -storepass ${password}`,
    );
    settings.push("enable_thrift_ssl=true", "timestamp_precision=ns");
    settings.push("key_store_path=/tls/server.p12", `key_store_pwd=${password}`);
    settings.push("trust_store_path=/tmp/trust.p12", `trust_store_pwd=${password}`);
    // A setting of 2.x; the older line asks no client for a certificate.
    if (hasTables(version)) settings.push("thrift_ssl_client_auth=true");
    const { ca: caCert, client } = material;
    tls = { mode: "verify-full", caCert, clientCert: client.cert, clientKey: client.key };
  }
  // The image overwrites MEMORY_SIZE of the environment, and sizes itself by the machine where it is not set.
  steps.push("exec /usr/bin/dumb-init -- entrypoint.sh all");
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--hostname", "iotdb", "--dns", "127.0.0.1"],
    ...["--cpus", "2", "--memory", "4g", "--memory-swap", "4g", "-p", "127.0.0.1::6667", ...volumes],
    ...settings.flatMap((setting) => ["-e", setting]),
    ...["--entrypoint", "bash", `${image.repository}@${image.digest}`, "-c", steps.join(" && ")],
  );
  const port = Number(docker("port", CONTAINER, "6667/tcp").trim().split(":").at(-1));
  const server: Server = { version, port, admin: DELIVERED, ...(tls === undefined ? {} : { tls }) };
  await untilUp(server);
  return server;
}
