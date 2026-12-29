/**
 * The live check's server: TDengine of each version the manifest names, from the open source package its maker
 * publishes, whose sum is pinned here. The package is unpacked in a plain Debian container, which runs the server and
 * taosAdapter with the configuration below and nothing else of the package. It reports nothing to its maker, and no
 * name outside the container can be looked up. One server at a time, within 2 CPUs and 3 GB, on a port that Docker
 * chooses on this machine alone. `stopServer` removes it, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Server {
  readonly version: string;
  readonly port: number;
  readonly admin: SignIn;
}

const IMAGE = "debian@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f";
const SUMS: Readonly<Record<string, string>> = {
  "3.3.8.8": "319f90ce2b19065cf933e1556d13f9a060e41cdd8f3484fe94b154a7d7658c3e",
  "3.4.4.2": "79e269b9e2dbca4228dcd1d58b62cc6851a3578f0958ff3a15df3aade68d62cd",
};
/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_TDENGINE_PREFIX ?? "libredb-tdengine-live";
const PACKAGES = join(tmpdir(), "libredb-tdengine-live-packages");
const START_TIMEOUT_MS = 90_000;
/** What the server is delivered with; `startServer` changes it. */
export const DELIVERED: SignIn = { user: "root", password: "taosdata" };

/** The versions the manifest states as measured. */
export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

const TAOS_CFG = `telemetryReporting 0
crashReporting 0
monitor 0
audit 0
fqdn td
firstEp td:6030
dataDir /var/lib/taos
logDir /var/log/taos
timezone UTC
supportVnodes 64
`;

const ADAPTER_TOML = `port = 6041
[log]
path = "/var/log/taos"
level = "info"
reservedDiskSize = "0"
[uploadKeeper]
enable = false
`;

const RUN = `#!/bin/bash
set -e
mkdir -p /pkg /var/lib/taos /var/log/taos /lib-taos
dpkg-deb -x /server.deb /pkg
T=/pkg/usr/local/taos
for l in $T/driver/lib*.so*; do b=$(basename "$l"); ln -sf "$l" "/lib-taos/$b"; ln -sf "$l" "/lib-taos/\${b%%.so*}.so"; ln -sf "$l" "/lib-taos/\${b%%.so*}.so.1"; done
export LD_LIBRARY_PATH=/lib-taos
$T/bin/taosd -c /etc/taos & D=$!
for _ in $(seq 200); do (exec 3<>/dev/tcp/td/6030) 2>/dev/null && break; sleep 0.2; done
$T/bin/taosadapter -c /etc/taos/taosadapter.toml & A=$!
trap 'kill $A $D 2>/dev/null; wait' TERM INT
wait -n; kill $A $D 2>/dev/null; wait
`;

/** A password of this run alone, which it prints nowhere. */
export const makePassword = (): string => `Aa1-${randomBytes(9).toString("hex")}`;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

const sumOf = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The package of a version, downloaded once and checked each time. */
async function packageOf(version: string): Promise<string> {
  const sum = SUMS[version];
  if (sum === undefined) throw new Error(`no package is pinned for TDengine ${version}`);
  const name = `tdengine-tsdb-oss-${version}-linux-x64.deb`;
  const file = join(PACKAGES, name);
  if (!existsSync(file)) {
    mkdirSync(PACKAGES, { recursive: true });
    const answer = await fetch(`https://downloads.tdengine.com/tdengine-tsdb-oss/${version}/${name}`);
    if (!answer.ok) throw new Error(`the download of ${name} answered ${answer.status}`);
    writeFileSync(`${file}.part`, new Uint8Array(await answer.arrayBuffer()));
    renameSync(`${file}.part`, file);
  }
  const found = sumOf(file);
  if (found !== sum) throw new Error(`${file} has the sum ${found}, not the pinned one`);
  return file;
}

let configuration: string | undefined;

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
  if (configuration !== undefined) rmSync(configuration, { recursive: true, force: true });
  configuration = undefined;
}

export interface Asked {
  readonly code: number;
  readonly desc?: string;
  readonly data?: readonly (readonly unknown[])[];
}

/** One statement over taosAdapter's REST service: the check makes databases and users, beside the package. */
async function ask({ port, admin }: Pick<Server, "port" | "admin">, sql: string, as = admin): Promise<Asked> {
  const answer = await fetch(`http://127.0.0.1:${port}/rest/sql`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${as.user}:${as.password}`)}` },
    body: sql,
  });
  return (await answer.json()) as Asked;
}

/** `ask` for a statement that has to succeed. */
export async function must(server: Server, sql: string): Promise<readonly (readonly unknown[])[]> {
  const { code, desc, data = [] } = await ask(server, sql);
  if (code !== 0) throw new Error(`${sql.slice(0, 200)} on ${server.version} answered ${code}: ${desc}`);
  return data;
}

/** Waits until the server signs somebody in and its node takes tables. */
async function untilUp(server: Server): Promise<void> {
  const until = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one question after the other until it answers.
      const { data } = await ask(server, "select 1 from information_schema.ins_dnodes where `status` = 'ready'");
      if (data?.length === 1) return;
    } catch {
      // Nothing listens yet.
    }
    if (Date.now() > until) throw new Error(`TDengine ${server.version} did not start: ${docker("logs", CONTAINER)}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Starts one version, still with the password it is delivered with. */
export async function startServer(version: string): Promise<Server> {
  stopServer();
  const file = await packageOf(version);
  configuration = mkdtempSync(join(tmpdir(), "tdengine-live-conf-"));
  writeFileSync(join(configuration, "taos.cfg"), TAOS_CFG);
  writeFileSync(join(configuration, "taosadapter.toml"), ADAPTER_TOML);
  writeFileSync(join(configuration, "run.sh"), RUN);
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--hostname", "td", "--dns", "127.0.0.1"],
    ...["--cpus", "2", "--memory", "3g", "--memory-swap", "3g", "-p", "127.0.0.1::6041"],
    ...["-v", `${file}:/server.deb:ro`, "-v", `${configuration}:/etc/taos:ro`, IMAGE, "bash", "/etc/taos/run.sh"],
  );
  const port = Number(docker("port", CONTAINER, "6041/tcp").trim().split(":").at(-1));
  const server: Server = { version, port, admin: DELIVERED };
  await untilUp(server);
  return server;
}

/** Fills `big` with 5,000,000 rows of 1,000 subtables and `many` with 100,000 subtables, with the package's own tool. */
export function fillLarge(server: Server): void {
  const { user, password } = server.admin;
  for (const [database, tables, rows] of [
    ["big", "1000", "5000"],
    ["many", "100000", "1"],
  ] as const) {
    docker(
      ...["exec", "-e", "LD_LIBRARY_PATH=/lib-taos", CONTAINER, "/pkg/usr/local/taos/bin/taosBenchmark"],
      ...["-c", "/etc/taos", "-h", "td", "-u", user, `-p${password}`],
      ...["-d", database, "-t", tables, "-n", rows, "-T", "2", "-v", "2", "-y"],
    );
  }
}
