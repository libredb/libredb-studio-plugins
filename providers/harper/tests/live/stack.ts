/**
 * The live check's server: the npm package `harper`, under the Apache licence 2.0, in the official Node.js image. The
 * image is pinned by digest and the package by its integrity, which is compared before it runs; no script of any
 * package runs at the install. The server listens on this machine alone, with ports that Docker chooses and a password
 * made for the run, and no name resolves in it. No agreement is accepted: a server that asks for one ends the run.
 */
import { execFileSync, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ADMIN, serverAt } from "./server";

const NODE = "node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202";
const INTEGRITY: Readonly<Record<string, string>> = {
  "5.4.6": "sha512-rQS8n3NEMxzevsx8jmLHXC72QWepYF2OXR4Uww5NNRboYljtA0MJx8WDgqhFf1alkuLQ5hg4hGWVe1UICD5+Og==",
  "5.3.7": "sha512-1ZOIr0ILrHy2B6Hi+MT7gSo9WlnRK5VhXfSyZHtBjzvy52QF4xVirwXcabxIrZNFjBIWqTs4VUME3Umad/Odrg==",
};
export const VERSIONS = Object.keys(INTEGRITY);

/** Another prefix lets two runs share one machine. */
export const PREFIX = process.env.LIBREDB_LIVE_HARPER_PREFIX ?? "libredb-harper-live";
const SERVER = `${PREFIX}-server`;
const INSTALL = `${PREFIX}-install`;
const volumeOf = (version: string): string => `${PREFIX}-${version}`;
const START_TIMEOUT_MS = 90_000;
const [HTTP, TLS] = [9_925, 9_943];
const LIMITS = ["--cpus", "2", "--memory", "2g", "--memory-swap", "2g"];

export interface Stack {
  readonly version: string;
  readonly port: number;
  /** The port that speaks TLS. */
  readonly secure: number;
  /** The password of the super user and of each user of seed.ts. */
  readonly password: string;
  /** The authority the server made for itself, and another one, as PEM. */
  readonly ca: string;
  readonly otherCa: string;
}

const docker = (args: readonly string[], stdio: StdioOptions = "pipe"): string =>
  (execFileSync("docker", args, { encoding: "utf8", stdio, maxBuffer: 2 ** 28 }) ?? "").trim();

export function stopStack(): void {
  const found = docker(["ps", "--all", "--quiet", "--filter", `name=^${PREFIX}-(server|install)$`]);
  if (found !== "") docker(["rm", "--force", "--volumes", ...found.split("\n")]);
}

/** Removes what the installs left. */
export function removeInstalls(): void {
  for (const version of VERSIONS) docker(["volume", "rm", "--force", volumeOf(version)]);
}

/** Runs `script` under Node.js in the container of the server, `input` being what it reads. */
export function runInside(script: string, input: string): string {
  const run = (args: readonly string[], given: string): string =>
    execFileSync("docker", ["exec", "--interactive", SERVER, ...args], {
      input: given,
      encoding: "utf8",
      maxBuffer: 2 ** 28,
    });
  run(["sh", "-c", "cat > /tmp/inside.mjs"], script);
  return run(["node", "/tmp/inside.mjs"], input);
}

/** Installs the package into a volume where it is not there yet, and compares what was installed with the pin. */
export function install(version: string): void {
  const pinned = INTEGRITY[version];
  if (pinned === undefined) throw new Error(`no package is pinned for Harper ${version}`);
  stopStack();
  const volume = ["--volume", `${volumeOf(version)}:/opt/harper`];
  const inside = (...command: string[]): string =>
    docker(["run", "--rm", "--name", INSTALL, ...LIMITS, ...volume, NODE, ...command]);
  if (docker(["volume", "ls", "--quiet", "--filter", `name=^${volumeOf(version)}$`]) === "") {
    inside(
      ...["npm", "install", "--prefix", "/opt/harper", "--ignore-scripts", "--no-audit", "--no-fund"],
      `harper@${version}`,
    );
  }
  const lock = JSON.parse(inside("cat", "/opt/harper/package-lock.json")) as {
    packages: Record<string, { integrity?: string; license?: string }>;
  };
  const installed = lock.packages["node_modules/harper"];
  if (installed?.integrity !== pinned || installed.license !== "Apache-2.0") {
    throw new Error(`harper@${version} is not the package that is pinned`);
  }
}

/** The last certificate the TLS port shows, which is the authority the server made for itself. */
function authorityOf(port: number): string {
  const shown = execFileSync("openssl", ["s_client", "-connect", `127.0.0.1:${port}`, "-showcerts"], {
    input: "",
    encoding: "utf8",
    stdio: "pipe",
  });
  const last = shown.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)?.at(-1);
  if (last === undefined) throw new Error("the TLS port showed no certificate");
  return `${last}\n`;
}

function anotherAuthority(dir: string): string {
  const key = join(dir, "other.key");
  const made = ["-newkey", "rsa:2048", "-nodes", "-keyout", key, "-days", "2", "-subj", "/CN=live other"];
  return execFileSync("openssl", ["req", "-x509", ...made], { encoding: "utf8", stdio: "pipe" });
}

/** Waits until the server answers its operations API, and ends where it asks for an agreement. */
async function serving(port: number, password: string): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    const isUp = await serverAt(port, password)
      .op("registration_info")
      .then(Boolean, () => false);
    if (isUp) return;
    const said = docker(["logs", "--tail", "40", SERVER]);
    if (/agreement|terms (?:&|and) conditions/i.test(said))
      throw new Error(`the server asks for an agreement:\n${said}`);
    if (Date.now() > end) throw new Error(`the server was not ready:\n${said}`);
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

const portOf = (inside: number): number =>
  Number(
    docker(["port", SERVER, `${inside}/tcp`])
      .split("\n")[0]
      ?.split(":")
      .at(-1),
  );

/** Starts the release `version`, installed before, with nothing in it. */
export async function startStack(version: string, dir: string): Promise<Stack> {
  stopStack();
  const password = randomBytes(18).toString("base64url");
  const settings = {
    ...{ HOME: "/tmp/home", ROOTPATH: "/tmp/hdb", HDB_ADMIN_USERNAME: ADMIN, HDB_ADMIN_PASSWORD: password },
    ...{ DEFAULTS_MODE: "prod", OPERATIONSAPI_NETWORK_PORT: HTTP, OPERATIONSAPI_NETWORK_SECUREPORT: TLS },
    ...{ LOGGING_STDSTREAMS: true, LOGGING_LEVEL: "info", LOCALSTUDIO_ENABLED: false },
  };
  docker([
    ...["run", "--detach", "--name", SERVER, ...LIMITS, "--user", "1000:1000", "--dns", "127.0.0.1"],
    ...["--publish", `127.0.0.1::${HTTP}`, "--publish", `127.0.0.1::${TLS}`],
    ...["--volume", `${volumeOf(version)}:/opt/harper:ro`],
    ...Object.entries(settings).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    ...[NODE, "sh", "-c", "mkdir -p /tmp/home && exec node /opt/harper/node_modules/harper/dist/bin/harper.js run"],
  ]);
  const [port, secure] = [portOf(HTTP), portOf(TLS)];
  await serving(port, password);
  return { version, port, secure, password, ca: authorityOf(secure), otherCa: anotherAuthority(dir) };
}
