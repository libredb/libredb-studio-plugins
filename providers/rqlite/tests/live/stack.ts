/**
 * The live check's servers: containers of one release, pinned by digest, with ports that Docker chooses on this machine
 * alone. Passwords and certificates are made for the run. Everything it starts is removed by `stopStack`, also after a
 * failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Node, nodeAt } from "./node";

const DIGESTS: Readonly<Record<string, string>> = {
  "8.43.4": "sha256:c1708f5f89e1023983ec44ebe2cb6c373b8b1e4a7f612dc670f391723840f467",
  "9.4.5": "sha256:cf4d7d35e0ce1532e4578ec580dda63554853c010371e3cbe2676a95f5003fb7",
  "10.11.1": "sha256:53ab8928b39d0c9e01e97458bbbed27a78ff0718908a14664ccd58dec90faa01",
};
export const VERSIONS = ["10.11.1", "9.4.5", "8.43.4"];

/** Another prefix lets two runs share one machine. */
export const PREFIX = process.env.LIBREDB_LIVE_RQLITE_PREFIX ?? "libredb-rqlite-live";
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 60_000;
const [HTTP, RAFT] = [4_001, 4_002];

/** The users of the nodes that ask for one, each with the one right of its name. */
export const USERS = ["all", "query", "execute", "status"] as const;
export type User = (typeof USERS)[number];

export interface Certificates {
  readonly ca: string;
  readonly otherCa: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

export interface Stack extends Certificates {
  readonly version: string;
  /** Asks for a user. */
  readonly main: number;
  /** Asks for nothing, and checks foreign keys. */
  readonly open: number;
  /** Speaks TLS, and asks for a client certificate and a user. */
  readonly secure: number;
  readonly passwords: Readonly<Record<User, string>>;
}

export interface Member {
  readonly container: string;
  readonly port: number;
}

export interface Cluster {
  readonly version: string;
  /** Three nodes of one cluster. */
  readonly nodes: readonly Member[];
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
  for (const [name, alternative] of Object.entries({ server: "DNS:localhost,IP:127.0.0.1", client: "DNS:studio" })) {
    openssl("req", ...key(`${name}.key`), "-out", `${name}.csr`, "-subj", `/CN=${name}`);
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

function makeUsers(dir: string): Stack["passwords"] {
  const passwords = Object.fromEntries(USERS.map((user) => [user, randomBytes(18).toString("base64url")]));
  const users = USERS.map((username) => ({ username, password: passwords[username], perms: [username] }));
  writeFileSync(join(dir, "users.json"), JSON.stringify(users));
  return passwords as Stack["passwords"];
}

function imageOf(version: string): string {
  const digest = DIGESTS[version];
  if (digest === undefined) throw new Error(`no image is pinned for rqlite ${version}`);
  return `rqlite/rqlite@${digest}`;
}

const nameOf = (node: string): string => `${PREFIX}-${node}`;

function start(node: string, image: string, docked: readonly string[], flags: readonly string[]): number {
  const name = nameOf(node);
  docker(
    ...["run", "--detach", "--name", name, "--hostname", name, "--network", NETWORK, "--memory", "384m"],
    ...["--cpus", "0.6", "--publish", `127.0.0.1::${HTTP}`, ...docked, image, "-node-id", node, ...flags],
  );
  return Number(docker("port", name, `${HTTP}/tcp`).split("\n")[0]?.split(":").at(-1));
}

/** Waits until the cluster `node` is in has a leader. */
async function serving(name: string, node: Node): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    if (await node.query("SELECT 1").then(Boolean, () => false)) return;
    if (Date.now() > end) throw new Error(`${name} was not ready:\n${docker("logs", "--tail", "20", nameOf(name))}`);
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Starts the release `version` as three nodes that know nothing of each other, with what they need in `dir`. */
export async function startStack(version: string, dir: string): Promise<Stack> {
  const image = imageOf(version);
  stopStack();
  const [certificates, passwords] = [makeCertificates(dir), makeUsers(dir)];
  docker("network", "create", NETWORK);
  const volume = ["--volume", `${dir}:/live:ro`];
  const auth = ["-auth", "/live/users.json"];
  const main = start("main", image, volume, auth);
  const open = start("open", image, [], ["-fk"]);
  const tls = ["-http-cert", "/live/server.pem", "-http-key", "/live/server.key", "-http-ca-cert", "/live/ca.pem"];
  const secure = start("secure", image, volume, [...auth, ...tls, "-http-verify-client"]);
  await serving("main", nodeAt(main, passwords.all));
  await serving("open", nodeAt(open));
  const { ca, clientCert: cert, clientKey: key } = certificates;
  await serving("secure", nodeAt(secure, passwords.all, { ca, cert, key }));
  return { version, main, open, secure, passwords, ...certificates };
}

/** Starts the release `version` as one cluster of three nodes. */
export async function startCluster(version: string): Promise<Cluster> {
  const image = imageOf(version);
  stopStack();
  docker("network", "create", NETWORK);
  const names = ["n1", "n2", "n3"];
  const join = ["-bootstrap-expect", "3", "-join", names.map((name) => `${nameOf(name)}:${RAFT}`).join(",")];
  const nodes = names.map((name) => ({ container: nameOf(name), port: start(name, image, [], join) }));
  for (const [at, { port }] of nodes.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one node after another.
    await serving(names[at] as string, nodeAt(port));
  }
  return { version, nodes };
}
