/**
 * The three pinned fixtures as containers of a live run: built from tests/fixtures/docker or pulled by digest, started
 * with a port on 127.0.0.1 that Docker picks, without extra privileges, and removed by name when the run ends.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CapturedTarget } from "../helpers/captures";

/** lemming's build of 2026-12-27. The project publishes one a day and may remove old ones. */
const LEMMING =
  "us-west1-docker.pkg.dev/openconfig-lemming/release/lemming@sha256:5166f3a87b6af82f38b7afc8321ff3bf3fcb20e7652a80f1db1d166d5c95d726";
const DOCKER = join(process.cwd(), "providers", "gnmi", "tests", "fixtures", "docker");
/** gNMI's registered port, which each fixture serves on inside its container. */
const PORT = "9339";
const READY_MS = 60_000;

export interface Container {
  readonly name: string;
  /** The image's own digest, as the provenance of what it answered. */
  readonly image: string;
  readonly port: number;
}

export interface TlsFiles {
  /** A directory with ca.crt, server.crt and server.key. */
  readonly directory: string;
  /** Whether the target asks for a client certificate; gnxi does unless told otherwise. */
  readonly mutual: boolean;
}

export interface Start {
  readonly tls?: TlsFiles;
  readonly user?: string;
  readonly password?: string;
  /** Build arguments of the sysrepo-gnmi image. */
  readonly data?: Readonly<Record<"INTERFACES" | "LARGE", string>>;
}

const started: string[] = [];

function docker(...args: readonly string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function pullLemming(): void {
  if (spawnSync("docker", ["image", "inspect", LEMMING], { stdio: "ignore" }).status === 0) return;
  const { status, stderr } = spawnSync("docker", ["pull", LEMMING], { encoding: "utf8" });
  if (status === 0) return;
  throw new Error(
    `lemming's pinned image cannot be pulled, so this run stops. If the project removed it, choose and measure a newer build by hand: ${stderr.trim()}`,
  );
}

function argumentsOf(target: CapturedTarget, { tls, user = "", password = "" }: Start): [string, string[]] {
  const files = tls === undefined ? undefined : ["/tls/server.key", "/tls/server.crt", "/tls/ca.crt"];
  if (target === "sysrepo-gnmi") return [`libredb-gnmi-fixture-${target}`, ["--insecure", "--bind", "0.0.0.0:9339"]];
  if (target === "lemming") {
    const base = [
      "/lemming/lemming",
      "--zapi_addr",
      "unix:/tmp/zserv.api",
      "--enable_fault=false",
      "--alsologtostderr",
    ];
    return [LEMMING, files ? [...base, `--tls_key_file=${files[0]}`, `--tls_cert_file=${files[1]}`] : base];
  }
  const credential = ["--username", user, "--password", password];
  if (!files) return [`libredb-gnmi-fixture-${target}`, ["--notls", ...credential]];
  const given = ["--key", files[0] as string, "--cert", files[1] as string, "--ca", files[2] as string];
  return [`libredb-gnmi-fixture-${target}`, [...given, ...credential, ...(tls?.mutual === true ? [] : ["--insecure"])]];
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    // Docker's own proxy accepts at once and closes when nothing listens behind it.
    const settle = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(500, () => settle(true));
    socket.on("error", () => settle(false)).on("close", () => settle(false));
  });
}

/** Starts one fixture and answers once it listens. */
export async function startContainer(target: CapturedTarget, start: Start = {}): Promise<Container> {
  const name = `libredb-gnmi-live-${target}`;
  if (target === "lemming") pullLemming();
  else {
    const build = Object.entries(start.data ?? {}).flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]);
    docker("build", "-q", "-t", `libredb-gnmi-fixture-${target}`, ...build, join(DOCKER, target));
  }
  const [image, args] = argumentsOf(target, start);
  const volume = start.tls === undefined ? [] : ["-v", `${start.tls.directory}:/tls:ro`];
  const limits = ["--cpus", "1", "--memory", "2g", "--shm-size", "512m", "-p", `127.0.0.1::${PORT}`];
  // The certificates of a run are readable by the user who made them alone.
  const user = start.tls === undefined || process.getuid === undefined ? [] : ["--user", String(process.getuid())];
  docker("run", "-d", "--name", name, ...limits, ...volume, ...user, image, ...args);
  started.push(name);
  const published = spawnSync("docker", ["port", name, PORT], { encoding: "utf8" });
  if (published.status !== 0) throw new Error(`${target} did not start: ${logsOf(name)}`);
  const port = Number(published.stdout.trim().split(":").at(-1));
  for (const end = Date.now() + READY_MS; ;) {
    // oxlint-disable-next-line no-await-in-loop -- one probe after another until the target listens.
    if (await accepts(port)) break;
    if (Date.now() > end) throw new Error(`${target} did not listen within ${READY_MS / 1000} s: ${logsOf(name)}`);
    // oxlint-disable-next-line no-await-in-loop -- the pause between two probes.
    await sleep(250);
  }
  return { name, image: target === "lemming" ? LEMMING : docker("image", "inspect", "-f", "{{.Id}}", image), port };
}

export function logsOf(name: string): string {
  const { stdout, stderr } = spawnSync("docker", ["logs", "--tail", "20", name], { encoding: "utf8" });
  return `${stdout}${stderr}`.trim();
}

/** Removes every container this run started. */
export function removeContainers(): void {
  for (const name of started.splice(0)) docker("rm", "-f", name);
}
