/**
 * CUBRID in a container of the live check's own, with three brokers: one for plain connections, one that takes TLS with
 * a certificate made here, and one whose ACCESS_MODE is RO. A second database keeps its text as iso88591.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfSignedPair } from "../helpers/self-signed";

/** The releases the package is checked with, each by its image. */
export const RELEASES = Object.freeze({
  "11.4": "cubrid/cubrid@sha256:a8c8792f8092cb4ddf200cf0ab1bb6caac164194d9aec9d6ff2a828c3ec1b604",
  "11.2": "cubrid/cubrid@sha256:bbf8622a60496060cfb96095f01df27e9b2236de6d254998ecbcf05fdbe8345d",
});
export type Release = keyof typeof RELEASES;

const NAME = `${process.env.LIBREDB_LIVE_CUBRID_PREFIX ?? "libredb-cubrid-live"}-${process.pid}`;
const START_MS = 3 * 60_000;
const PORTS = { plain: 33_000, tls: 30_000, reader: 33_100 };

export interface LiveServer {
  readonly release: Release;
  readonly port: number;
  readonly tlsPort: number;
  /** The port of the broker whose ACCESS_MODE is RO. */
  readonly readerPort: number;
  readonly caCert: string;
  readonly database: string;
  /** The database whose text is iso88591. */
  readonly latin: string;
  /** The passwords of the two users the checks make. */
  readonly passwords: { readonly shop: string; readonly clerk: string };
}

function docker(...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.toString().slice(0, 1_000)}`);
  return stdout.toString() + stderr.toString();
}

const inside = (script: string): string => docker("exec", "-u", "cubrid", NAME, "bash", "-c", script);

/** The image's own configuration with small buffers, its first broker on TLS and one more that only reads. */
const CONFIGURE = `cd $CUBRID/conf
sed -i "s/^data_buffer_size=.*/data_buffer_size=64M/; s/^log_buffer_size=.*/log_buffer_size=16M/" cubrid.conf
awk '/^\\[%query_editor\\]/{q=1} /^\\[%BROKER1\\]/{q=0} { if (q && /^SSL/) print "SSL =ON"; else print }' cubrid_broker.conf > /tmp/broker.conf
printf '%s\\n' "" "[%READER]" "SERVICE =ON" "SSL =OFF" "BROKER_PORT =${PORTS.reader}" "MIN_NUM_APPL_SERVER =2" "MAX_NUM_APPL_SERVER =5" "APPL_SERVER_SHM_ID =${PORTS.reader}" "LOG_DIR =log/broker/sql_log" "ERROR_LOG_DIR =log/broker/error_log" "SQL_LOG =OFF" "TIME_TO_KILL =120" "SESSION_TIMEOUT =300" "KEEP_CONNECTION =AUTO" "CCI_DEFAULT_AUTOCOMMIT =ON" "ACCESS_MODE =RO" >> /tmp/broker.conf
cp /tmp/broker.conf cubrid_broker.conf
mkdir -p $CUBRID_DATABASES/latin && cd $CUBRID_DATABASES/latin
cubrid createdb --db-volume-size=64M --log-volume-size=64M latin en_US.iso88591 > /tmp/createdb.log 2>&1
cubrid broker stop > /tmp/stop.log 2>&1
cubrid server stop testdb >> /tmp/stop.log 2>&1
cubrid server start testdb > /tmp/start.log 2>&1 && cubrid server start latin >> /tmp/start.log 2>&1 && cubrid broker start >> /tmp/start.log 2>&1 || { cat /tmp/start.log >&2; exit 1; }`;

/** Starts the server and waits until it answers, which takes less than a minute with one CPU. */
export async function startServer(release: Release): Promise<LiveServer> {
  const { cert, key } = selfSignedPair();
  const limits = ["--cpus", "1", "--memory", "2g", "--memory-swap", "2g"];
  const ports = Object.values(PORTS).flatMap((port) => ["-p", `127.0.0.1::${port}`]);
  const settings = ["-e", "CUBRID_LOCALE=en_US.utf8", "-e", "CUBRID_DB=testdb"];
  docker("run", "-d", "--name", NAME, ...limits, ...ports, ...settings, RELEASES[release]);
  const until = performance.now() + START_MS;
  while (!docker("logs", NAME).includes("server start: success")) {
    if (docker("inspect", "-f", "{{.State.Running}}", NAME).trim() !== "true") {
      throw new Error(`The server stopped: ${docker("logs", "--tail", "20", NAME)}`);
    }
    if (performance.now() > until) throw new Error("The server did not start within 3 minutes.");
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await Bun.sleep(1_000);
  }
  const directory = mkdtempSync(join(tmpdir(), "cubrid-live-tls-"));
  try {
    for (const [file, text] of [
      ["cas_ssl_cert.crt", cert],
      ["cas_ssl_cert.key", key],
    ] as const) {
      writeFileSync(join(directory, file), text, { mode: 0o600 });
      docker("cp", join(directory, file), `${NAME}:/home/cubrid/CUBRID/conf/${file}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  docker("exec", NAME, "bash", "-c", "chown cubrid:cubrid /home/cubrid/CUBRID/conf/cas_ssl_cert.*");
  inside(CONFIGURE);
  const portOf = (port: number): number => Number(docker("port", NAME, String(port)).trim().split(":").at(-1));
  const secret = (): string => `p${randomBytes(12).toString("hex")}`;
  return {
    release,
    port: portOf(PORTS.plain),
    tlsPort: portOf(PORTS.tls),
    readerPort: portOf(PORTS.reader),
    caCert: cert,
    database: "testdb",
    latin: "latin",
    passwords: { shop: secret(), clerk: secret() },
  };
}

/** Removes the container and its volumes. */
export function stopServer(): void {
  Bun.spawnSync(["docker", "rm", "-f", "-v", NAME]);
}
