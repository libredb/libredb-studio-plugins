/**
 * SAP HANA, express edition, in a container of the live check's own. It has a licence of SAP's, which the developer
 * accepts by a variable or not at all.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const IMAGE = "saplabs/hanaexpress@sha256:fbecc062e878f31f56804c73c7d6ecee139330df0e41c7762d058c58c89fbd24";
const NAME = `${process.env.LIBREDB_LIVE_SAPHANA_PREFIX ?? "libredb-saphana-live"}-${process.pid}`;
const MEMORY = "10g";
const FREE_GIB = 14;
const START_MS = 15 * 60_000;
/** The tenant's port is the one the system database names, so both are published as they are. */
const PORTS = { system: 39_017, tenant: 39_041 };

export interface LiveServer {
  readonly port: number;
  readonly systemPort: number;
  readonly password: string;
}

function docker(...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.toString().slice(0, 1_000)}`);
  return stdout.toString() + stderr.toString();
}

function requireLicence(): void {
  if (process.env.SAP_HANA_EXPRESS_LICENSE === "accept") return;
  throw new Error(
    "SAP HANA, express edition, has its own licence. Read it at SAP, and set SAP_HANA_EXPRESS_LICENSE=accept if you accept it.",
  );
}

function requireMemory(): void {
  const kib = /MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
  if (Number(kib) < FREE_GIB * 1024 * 1024) throw new Error(`The server needs ${FREE_GIB} GB of free memory to start.`);
}

let directory: string | undefined;

/** Starts the server and waits until its tenant answers, which takes about four minutes with two CPUs. */
export async function startServer(): Promise<LiveServer> {
  requireLicence();
  requireMemory();
  const password = `Aa1${randomBytes(12).toString("hex")}`;
  directory = mkdtempSync(join(tmpdir(), "saphana-live-secret-"));
  const file = join(directory, "password.json");
  writeFileSync(file, JSON.stringify({ master_password: password }));
  // The server reads it as a user of its own.
  chmodSync(directory, 0o755);
  chmodSync(file, 0o644);
  const limits = ["--cpus", "2", "--memory", MEMORY, "--memory-swap", MEMORY];
  const ports = Object.values(PORTS).flatMap((port) => ["-p", `127.0.0.1:${port}:${port}`]);
  const volumes = ["-v", `${NAME}:/hana/mounts`, "-v", `${directory}:/hana/secret:ro`];
  const accepted = ["--passwords-url", "file:///hana/secret/password.json", "--agree-to-sap-license"];
  docker("run", "-d", "--name", NAME, "--hostname", "hxe", ...limits, ...ports, ...volumes, IMAGE, ...accepted);
  const until = performance.now() + START_MS;
  while (!docker("logs", NAME).includes("Startup finished!")) {
    if (docker("inspect", "-f", "{{.State.Running}}", NAME).trim() !== "true") {
      throw new Error(`The server stopped: ${docker("logs", "--tail", "20", NAME)}`);
    }
    if (performance.now() > until) throw new Error("The server did not start within 15 minutes.");
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await Bun.sleep(2_000);
  }
  return { port: PORTS.tenant, systemPort: PORTS.system, password };
}

/** Removes the container, its volume and the password. */
export function stopServer(): void {
  Bun.spawnSync(["docker", "rm", "-f", "-v", NAME]);
  Bun.spawnSync(["docker", "volume", "rm", "-f", NAME]);
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
}
