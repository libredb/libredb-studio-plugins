/**
 * The live check's servers: containers of one release, pinned by digest, with ports that Docker chooses on this machine
 * alone and no way to resolve a name of the network. Tokens and certificates are made for the run. Everything it starts
 * is removed by `stopStack`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, agentAt } from "./agent";

const DIGESTS: Readonly<Record<string, string>> = {
  "1.21.5": "sha256:6126c30072690cb3173a450ff5bde120c3a01e11c9dccab83b1b2314d4c828bd",
  "2.0.4": "sha256:1c59f007df8ea1c21b2558dc73ef8d99047bc895d9e52e635d1e745e35fe9a54",
  "2.1.1": "sha256:a88c5e1c766c8060c70310127b045ab9073b97e7bbeb81da63906c8e23738e04",
};
export const VERSIONS = ["2.1.1", "2.0.4", "1.21.5"];

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_CONSUL_PREFIX ?? "libredb-consul-live";
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 60_000;
const [PLAIN, SECURE] = [8_500, 8_501];

export interface Certificates {
  readonly ca: string;
  readonly otherCa: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

export interface Stack extends Certificates {
  readonly version: string;
  /** With tokens, and nothing allowed without one. */
  readonly main: { readonly port: number; readonly tlsPort: number };
  /** Without tokens. It takes writes from other addresses alone, and a client certificate over TLS. */
  readonly closed: { readonly port: number; readonly tlsPort: number };
  /** The token of everything on `main`. */
  readonly management: string;
}

export interface Member {
  readonly container: string;
  readonly port: number;
}

export interface Clusters {
  readonly version: string;
  /** One server in each of the datacenters dc1 and dc2, which know each other. */
  readonly datacenters: readonly [Member, Member];
  /** Three servers of one datacenter. */
  readonly servers: readonly [Member, Member, Member];
}

export const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

export function stopStack(): void {
  const found = docker("ps", "--all", "--quiet", "--filter", `name=^${PREFIX}-`);
  if (found !== "") docker("rm", "--force", "--volumes", ...found.split("\n"));
  if (docker("network", "ls", "--quiet", "--filter", `name=^${NETWORK}$`) !== "") docker("network", "rm", NETWORK);
}

/** Two authorities, and a certificate of the first for the server and for a client. */
function makeCertificates(dir: string): Certificates {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", name];
  for (const name of ["ca", "other"]) {
    openssl("req", "-x509", ...key(`${name}.key`), "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=live ${name}`);
  }
  const names = { server: "DNS:localhost,DNS:server.dc1.consul,IP:127.0.0.1", client: "DNS:studio" };
  for (const [name, alternative] of Object.entries(names)) {
    openssl("req", ...key(`${name}.key`), "-out", `${name}.csr`, "-subj", `/O=Example Org/CN=${name}`);
    writeFileSync(join(dir, "extension"), `subjectAltName=${alternative}\n`);
    const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "extension"];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signed, "-out", `${name}.pem`);
  }
  // The server in the container is another user, and the folder is the run's own.
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "server.key"), 0o644);
  const read = (name: string) => openssl(name.endsWith("key") ? "pkey" : "x509", "-in", name);
  return {
    ca: read("ca.pem"),
    otherCa: read("other.pem"),
    clientCert: read("client.pem"),
    clientKey: read("client.key"),
  };
}

function imageOf(version: string): string {
  const digest = DIGESTS[version];
  if (digest === undefined) throw new Error(`no image is pinned for Consul ${version}`);
  return `hashicorp/consul@${digest}`;
}

const portOf = (name: string, port: number): number =>
  Number(docker("port", `${PREFIX}-${name}`, `${port}/tcp`).split("\n")[0]?.split(":").at(-1));

function start(name: string, image: string, config: object, docked: readonly string[], servers = 1): void {
  docker(
    ...["run", "--detach", "--name", `${PREFIX}-${name}`, "--dns", "127.0.0.1", ...docked],
    ...["--publish", `127.0.0.1::${PLAIN}`, "--publish", `127.0.0.1::${SECURE}`],
    ...["--env", `CONSUL_LOCAL_CONFIG=${JSON.stringify({ disable_update_check: true, node_name: name, ...config })}`],
    ...[image, "agent", "-client", "0.0.0.0", "-server", `-bootstrap-expect=${servers}`],
  );
}

/** Waits until the servers `agent` is one of have a leader, and it knows itself in the catalog. */
export async function serving(name: string, agent: Agent, servers = 1): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    const state = await agent.json<object[]>("GET", "/v1/health/service/consul?passing").catch(() => []);
    if (state.length >= servers) return;
    if (Date.now() > end) {
      throw new Error(`${name} was not ready:\n${docker("logs", "--tail", "20", `${PREFIX}-${name}`)}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Starts the release `version` as two servers that know nothing of each other, with what they need in `dir`. */
export async function startStack(version: string, dir: string): Promise<Stack> {
  const image = imageOf(version);
  stopStack();
  const certificates = makeCertificates(dir);
  const management = randomUUID();
  const tls = (asks: boolean) => ({
    ports: { https: SECURE },
    tls: {
      defaults: { ca_file: "/live/ca.pem", cert_file: "/live/server.pem", key_file: "/live/server.key" },
      https: { verify_incoming: asks },
    },
  });
  const volume = ["--volume", `${dir}:/live:ro`];
  const acl = {
    enabled: true,
    default_policy: "deny",
    tokens: { initial_management: management, agent: management },
  };
  start("main", image, { ...tls(false), acl }, [...volume, "--memory", "900m", "--cpus", "1.5"]);
  const closed = { ...tls(true), http_config: { allow_write_http_from: ["192.0.2.0/24"] } };
  start("closed", image, closed, [...volume, "--memory", "300m", "--cpus", "0.3"]);
  const ports = (name: string) => ({ port: portOf(name, PLAIN), tlsPort: portOf(name, SECURE) });
  await serving("main", agentAt(ports("main").port, management));
  await serving("closed", agentAt(ports("closed").port));
  return { version, main: ports("main"), closed: ports("closed"), management, ...certificates };
}

/** Starts the release `version` as two datacenters and as one of three servers. */
export async function startClusters(version: string): Promise<Clusters> {
  const image = imageOf(version);
  stopStack();
  docker("network", "create", NETWORK);
  const docked = ["--network", NETWORK, "--memory", "400m", "--cpus", "0.35"];
  const member = (name: string): Member => ({ container: `${PREFIX}-${name}`, port: portOf(name, PLAIN) });
  for (const datacenter of ["dc1", "dc2"]) {
    start(datacenter, image, { datacenter, retry_join_wan: [`${PREFIX}-dc1`] }, docked);
  }
  const names = ["e1", "e2", "e3"];
  for (const name of names) {
    start(name, image, { datacenter: "many", retry_join: names.map((each) => `${PREFIX}-${each}`) }, docked, 3);
  }
  for (const name of ["dc1", "dc2", ...names]) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    await serving(name, agentAt(member(name).port), name.startsWith("e") ? 3 : 1);
  }
  return {
    version,
    datacenters: [member("dc1"), member("dc2")],
    servers: [member("e1"), member("e2"), member("e3")],
  };
}
