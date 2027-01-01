/**
 * The live check's servers: Azurite twice, over HTTP and over HTTPS with access tokens, each in a container of this
 * check's own name, on ports of this machine alone and on a network that forwards nothing to the outside. Both hold
 * everything in memory, so they begin empty and leave nothing behind.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { makeTlsMaterial } from "../helpers/tls-material";

export interface Server {
  readonly port: number;
  readonly tls: boolean;
  /** The authority that signed the certificate of the server with TLS, as PEM. */
  readonly ca: string;
}

const { repository, digest } = manifest.compatibility[0]!.tested[0]!.image;
/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_AZURESTORAGE_PREFIX ?? "libredb-azurestorage-live";
const NAMES = [`${PREFIX}-http`, `${PREFIX}-tls`] as const;
const NETWORK = `${PREFIX}-net`;
/** The port of the blobs of each; queues and tables are on the two after it. */
const PORTS = [28_550, 28_560] as const;
const START_TIMEOUT_MS = 60_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

/** The names of this check's containers that are there, running or not. */
export function containers(): readonly string[] {
  const names = docker("ps", "--all", "--filter", `name=^${PREFIX}-`, "--format", "{{.Names}}");
  return names.split("\n").filter((name) => name !== "");
}

/** Removes the containers and answers how many there were. */
export function stopServers(): number {
  const there = containers();
  if (there.length > 0) docker("rm", "--force", "--volumes", ...there);
  try {
    execFileSync("docker", ["network", "rm", NETWORK], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start does.
  }
  return there.length;
}

async function answers(port: number): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after nobody answered.
    const open = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      // Docker opens the port before the server listens, and closes the connection as long as it does not.
      const timer = setTimeout(() => resolve(true), 300);
      for (const event of ["error", "close"] as const) {
        socket.once(event, () => {
          clearTimeout(timer);
          resolve(false);
        });
      }
      socket.once("connect", () => undefined);
      setTimeout(() => socket.destroy(), 400);
    });
    if (open) return;
    if (Date.now() > end) throw new Error(`nothing answers on port ${port}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Starts both servers, `scratch` being a folder for the certificate. */
export async function startServers(scratch: string): Promise<readonly [Server, Server]> {
  stopServers();
  const { ca, server } = makeTlsMaterial();
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "cert.pem"), server.cert);
  writeFileSync(join(scratch, "key.pem"), server.key, { mode: 0o644 });
  docker("network", "create", "--opt", "com.docker.network.bridge.enable_ip_masquerade=false", NETWORK);
  const run = (at: 0 | 1, ...more: string[]): void => {
    const published = [0, 1, 2].flatMap((service) => [
      "--publish",
      `127.0.0.1:${PORTS[at] + service}:${10_000 + service}`,
    ]);
    docker(
      ...["run", "--detach", "--name", NAMES[at], "--network", NETWORK, "--dns", "127.0.0.1"],
      ...["--cpus", "1", "--memory", "1g", "--volume", `${scratch}:/cert:ro`, ...published],
      `${repository}@${digest}`,
      ...["azurite", "--blobHost", "0.0.0.0", "--queueHost", "0.0.0.0", "--tableHost", "0.0.0.0"],
      ...["--inMemoryPersistence", "--disableTelemetry", ...more],
    );
  };
  run(0);
  run(1, "--oauth", "basic", "--cert", "/cert/cert.pem", "--key", "/cert/key.pem");
  await Promise.all(PORTS.flatMap((port) => [0, 1, 2].map((service) => answers(port + service))));
  return [
    { port: PORTS[0], tls: false, ca },
    { port: PORTS[1], tls: true, ca },
  ];
}
