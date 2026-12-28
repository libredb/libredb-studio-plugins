/**
 * The live check's own ChirpStack: the server and what it needs, a gateway bridge and a TLS proxy, each image pinned by
 * digest, on a network of their own, published on loopback ports Docker picks, and removed at the end of the run.
 *
 * `LIBREDB_LIVE_CHIRPSTACK_PREFIX` replaces the prefix of every name. The whole stack takes at most 2 CPUs and 3 GB.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTlsMaterial } from "../helpers/tls-material";

const CONFIGURATION = path.resolve(import.meta.dir, "../fixtures/docker");

const IMAGES = {
  postgres: "postgres@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20",
  redis: "redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
  mosquitto: "eclipse-mosquitto@sha256:fa12172a051310efe5bcb7a6a11b77bd5faacb82cbacd7742aa758bf024fd8e4",
  chirpstack: "chirpstack/chirpstack@sha256:8dc272e14f323c1cbc437a3fda2eff6a130bea060db9eb906d3a5bbdba772f74",
  bridge:
    "chirpstack/chirpstack-gateway-bridge@sha256:cc820a195e739fa653c6d7fd403abe73b9b0c79b5dd4ab0f4bf9c6443470121b",
  nginx: "nginx@sha256:e9eaa7298465eab06d618c51556fdcf3fb5061f9ff40bd28ee898fbd7ee7f900",
};

export interface Stack {
  /** ChirpStack's own port, plaintext gRPC and web interface. */
  readonly api: number;
  /** The proxy's port: the same API over TLS, under a certificate for localhost that `ca` signed. */
  readonly tls: number;
  /** The gateway bridge's UDP port. */
  readonly udp: number;
  readonly ca: string;
  readonly otherCa: string;
  /** ChirpStack's log since the epoch milliseconds given. */
  log(since: number): string;
  stop(): void;
}

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function until(what: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + 90_000;
  while (!(await ready())) {
    if (Date.now() > end) throw new Error(`${what} was not ready in 90 seconds`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const answers = (work: () => unknown): boolean => {
  try {
    work();
    return true;
  } catch {
    // Not yet: `until` asks again and says what never answered.
    return false;
  }
};

export async function startStack(): Promise<Stack> {
  const prefix = `${process.env.LIBREDB_LIVE_CHIRPSTACK_PREFIX ?? "libredb-live-chirpstack"}-${randomBytes(4).toString("hex")}`;
  const material = makeTlsMaterial();
  const certificates = mkdtempSync(path.join(tmpdir(), "chirpstack-live-"));
  writeFileSync(path.join(certificates, "server.crt"), material.cert);
  writeFileSync(path.join(certificates, "server.key"), material.key);
  const started: string[] = [];
  const stop = () => {
    if (started.length > 0) docker("rm", "-f", "-v", ...started);
    docker("network", "rm", prefix);
    rmSync(certificates, { recursive: true, force: true });
  };
  const run = (name: keyof typeof IMAGES, cpus: string, memory: string, options: string[], ...command: string[]) => {
    const container = `${prefix}-${name}`;
    started.push(container);
    const limits = ["--cpus", cpus, "--memory", memory];
    docker(
      ...["run", "-d", "--name", container, "--network", prefix, "--network-alias", name],
      ...limits,
      ...options,
      IMAGES[name],
      ...command,
    );
    return container;
  };
  const mount = (from: string, to: string) => ["-v", `${path.join(CONFIGURATION, from)}:${to}:ro`];
  const port = (container: string, inside: string) =>
    Number(docker("port", container, inside).split("\n")[0]?.split(":").pop());

  docker("network", "create", prefix);
  try {
    const user = ["-e", "POSTGRES_USER=chirpstack", "-e", "POSTGRES_PASSWORD=chirpstack"];
    const data = ["--tmpfs", "/var/lib/postgresql"];
    const postgres = run("postgres", "0.5", "768m", [
      ...user,
      ...data,
      ...mount("postgres", "/docker-entrypoint-initdb.d"),
    ]);
    run("redis", "0.2", "256m", ["--tmpfs", "/data"]);
    run("mosquitto", "0.1", "128m", mount("mosquitto", "/mosquitto/config"));
    // Asked over TCP: the image's first server, which runs the init script, listens on its socket alone.
    await until("PostgreSQL", () =>
      answers(() => docker("exec", postgres, "psql", "-h", "127.0.0.1", "-U", "chirpstack", "-c", "select 1")),
    );
    const secret = ["-e", `API_SECRET=${randomBytes(24).toString("hex")}`];
    const chirpstack = run(
      "chirpstack",
      "0.8",
      "1g",
      [...secret, "-p", "127.0.0.1::8080", ...mount("chirpstack", "/etc/chirpstack")],
      ...["-c", "/etc/chirpstack"],
    );
    const api = port(chirpstack, "8080/tcp");
    await until("ChirpStack", () =>
      fetch(`http://127.0.0.1:${api}/`).then(
        (response) => response.ok,
        () => false,
      ),
    );
    const topics = { EVENT: "event/{{ .EventType }}", STATE: "state/{{ .StateType }}", COMMAND: "command/#" };
    const bridge = run("bridge", "0.2", "256m", [
      ...["-p", "127.0.0.1::1700/udp", "-e", "INTEGRATION__MQTT__AUTH__GENERIC__SERVERS=tcp://mosquitto:1883"],
      ...Object.entries(topics).flatMap(([kind, topic]) => [
        "-e",
        `INTEGRATION__MQTT__${kind}_TOPIC_TEMPLATE=eu868/gateway/{{ .GatewayID }}/${topic}`,
      ]),
    ]);
    const nginx = run("nginx", "0.2", "128m", [
      ...["-p", "127.0.0.1::8443", "-v", `${certificates}:/certificates:ro`],
      ...mount("nginx/nginx.conf", "/etc/nginx/nginx.conf"),
    ]);
    return {
      api,
      tls: port(nginx, "8443/tcp"),
      udp: port(bridge, "1700/udp"),
      ca: material.ca,
      otherCa: material.otherCa,
      // ChirpStack colours its log, and the colours stand between a field's name and its value.
      log: (since) => Bun.stripANSI(docker("logs", "--since", new Date(since).toISOString(), chirpstack)),
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}
