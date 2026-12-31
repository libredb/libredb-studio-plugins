/**
 * Exasol's free single-node edition in a container of the live check's own: one container, two CPUs, 3,500 MB, on this
 * machine's own address and on a network without a way out. Its terms are Exasol's, and the person who starts the check
 * accepts them or not at all. It needs `docker` and `openssl` on the path.
 */
import { createHash, X509Certificate } from "node:crypto";

const IMAGE = "exasol/nano:2026.2.0-nano.9@sha256:ce8d7dec4c7da925ddab438834576c35925b8b1e93459e5bf284afd114b1b1df";
const MEMORY = "3500m";
const START_MS = 180_000;
/** The password the image is delivered with, on a server that nothing but this machine reaches. */
const PASSWORD = "exasol";
export const TERMS =
  "This check starts Exasol's free single-node edition, which has terms of its own: read them at https://www.exasol.com/terms-and-conditions and start the check with --accept-exasol-terms if you accept them.";

export interface LiveServer {
  readonly port: number;
  /** The server's own certificate, as PEM. */
  readonly certificate: string;
  readonly password: string;
}

function docker(...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.toString().slice(0, 1_000)}`);
  return stdout.toString() + stderr.toString();
}

/** The certificate the server at `port` shows, as openssl reads it; its fingerprint is compared with the server's word. */
function shownCertificate(port: number): X509Certificate {
  const { stdout } = Bun.spawnSync(["openssl", "s_client", "-connect", `127.0.0.1:${port}`], { stdin: "ignore" });
  const [pem] = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(stdout.toString()) ?? [];
  if (pem === undefined) throw new Error("The server shows no certificate.");
  return new X509Certificate(pem);
}

/** Starts the server as `name` and waits until it says that it runs, with the fingerprint of its certificate. */
export async function startServer(name: string): Promise<LiveServer> {
  docker("network", "create", "-o", "com.docker.network.bridge.enable_ip_masquerade=false", name);
  const limits = ["--cpus", "2", "--memory", MEMORY, "--memory-swap", MEMORY, "--shm-size", "512m"];
  const reach = ["--network", name, "--dns", "127.0.0.1", "-p", "127.0.0.1::8563"];
  docker("run", "-d", "--name", name, ...limits, ...reach, IMAGE);
  const until = performance.now() + START_MS;
  let fingerprint: string | undefined;
  while (fingerprint === undefined) {
    const log = docker("logs", name);
    if (log.includes("now up and running")) fingerprint = /localhost\/([0-9a-f]{64}):8563/i.exec(log)?.[1];
    if (docker("inspect", "-f", "{{.State.Running}}", name).trim() !== "true") throw new Error("The server stopped.");
    if (performance.now() > until) throw new Error("The server did not start.");
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    if (fingerprint === undefined) await Bun.sleep(500);
  }
  const port = Number(/:(\d+)$/m.exec(docker("port", name, "8563"))?.[1]);
  const certificate = shownCertificate(port);
  const shown = createHash("sha256").update(certificate.raw).digest("hex");
  if (shown !== fingerprint.toLowerCase()) throw new Error("The server shows another certificate than it names.");
  return { port, certificate: certificate.toString(), password: PASSWORD };
}

/** Removes the container with its volumes, and its network. */
export function stopServer(name: string): void {
  Bun.spawnSync(["docker", "rm", "-f", "-v", name]);
  Bun.spawnSync(["docker", "network", "rm", name]);
}
