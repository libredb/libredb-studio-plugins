/**
 * The live check's servers: one container for each configuration of one release, pinned by digest, with ports that
 * Docker chooses on this machine alone. Passwords and certificates are made for the run. Everything it starts is
 * removed by `stopStack`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { word } from "./writer";

const DIGESTS: Readonly<Record<string, string>> = {
  "3.8.8": "sha256:85149ba76dfeb761c2c4b10fd557aff51f98a533e7731b584c08c05c6684570d",
  "3.9.7": "sha256:0601c90128c8031369f926c6c8e65700434ab2b1bb25718f86636202ca23c5d6",
  "3.10.0": "sha256:e77e33de6270b455200e45c331aa247df422b1c4b9b7ee82767899daaf49be69",
};
export const VERSIONS = ["3.10.0", "3.9.7", "3.8.8"];

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_ZOOKEEPER_PREFIX ?? "libredb-zookeeper-live";
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 40_000;
const [PLAIN, SECURE] = [2_181, 2_281];

const NETTY = "serverCnxnFactory=org.apache.zookeeper.server.NettyServerCnxnFactory";
const SASL = "authProvider.sasl=org.apache.zookeeper.server.auth.SASLAuthenticationProvider";
const STORES = [
  "ssl.keyStore.location=/live/server.store.pem",
  "ssl.keyStore.type=PEM",
  "ssl.trustStore.location=/live/ca.pem",
  "ssl.trustStore.type=PEM",
  "authProvider.x509=org.apache.zookeeper.server.auth.X509AuthenticationProvider",
];
const SECURED = [NETTY, `secureClientPort=${SECURE}`, ...STORES];
const JAAS = "-Djava.security.auth.login.config=/live/jaas.conf";
const NO_FIPS = "-Dzookeeper.fips-mode=false";

interface Server {
  readonly config: readonly string[];
  readonly flags: string;
  readonly heapMib: number;
}

const made = (): string => randomBytes(12).toString("hex");
/** Each user's password. Two hold what is no ASCII, since SASL and a digest each write it in a way of their own. */
const PASSWORDS = { ann: made(), super: made(), alice: `${made()}ü`, жук: `${made()}жук` } as const;
const superDigest = createHash("sha1").update(`super:${PASSWORDS.super}`).digest("base64");
const SERVERS = {
  /** Every sign-in, and what is not on by default. */
  main: {
    config: [...SECURED, SASL, "ssl.clientAuth=want", "extendedTypesEnabled=true", "maxClientCnxns=0"],
    flags: `${NO_FIPS} ${JAAS} -Dzookeeper.DigestAuthenticationProvider.superDigest=super:${superDigest}`,
    heapMib: 640,
  },
  /** One that serves nobody without SASL. */
  strict: { config: [SASL, "sessionRequireClientSASLAuth=true"], flags: `${NO_FIPS} ${JAAS}`, heapMib: 128 },
  /** One as it is delivered, for one connection of an address. */
  single: { config: ["maxClientCnxns=1"], flags: "", heapMib: 128 },
  /** One that asks for a client certificate, and with SASL as it is delivered. */
  certified: { config: [...SECURED, SASL], flags: JAAS, heapMib: 128 },
} as const satisfies Record<string, Server>;
export type ServerName = keyof typeof SERVERS;
const NAMES = Object.keys(SERVERS) as readonly ServerName[];
const MEMBERS = ["1", "2", "3"] as const;

const BASE = ["dataDir=/data", "dataLogDir=/datalog", "tickTime=2000", "initLimit=5", "syncLimit=2"];

export interface Stack {
  readonly version: string;
  readonly ports: Readonly<Record<ServerName, number>>;
  readonly passwords: typeof PASSWORDS;
  readonly tlsPorts: { readonly main: number; readonly certified: number };
  readonly ca: string;
  readonly otherCa: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

export interface Ensemble {
  readonly version: string;
  /** The containers, and the port of each. */
  readonly members: readonly { readonly container: string; readonly port: number }[];
}

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

export function stopStack(): void {
  const found = docker("ps", "--all", "--quiet", "--filter", `name=^${PREFIX}-`);
  if (found !== "") docker("rm", "--force", "--volumes", ...found.split("\n"));
  if (docker("network", "ls", "--quiet", "--filter", `name=^${NETWORK}$`) !== "") docker("network", "rm", NETWORK);
}

/** Two authorities, and a certificate of the first for the server and for a client. */
function makeCertificates(dir: string): Pick<Stack, "ca" | "otherCa" | "clientCert" | "clientKey"> {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", name];
  for (const name of ["ca", "other"]) {
    openssl("req", "-x509", ...key(`${name}.key`), "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=live ${name}`);
  }
  const names = { server: "DNS:localhost,IP:127.0.0.1", client: "DNS:studio" };
  for (const [name, alternative] of Object.entries(names)) {
    openssl("req", ...key(`${name}.key`), "-out", `${name}.csr`, "-subj", `/O=Example Org/CN=${name}`);
    writeFileSync(join(dir, "extension"), `subjectAltName=${alternative}\n`);
    const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "extension"];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signed, "-out", `${name}.pem`);
  }
  const read = (name: string) => openssl(name.endsWith("key") ? "pkey" : "x509", "-in", name);
  writeFileSync(join(dir, "server.store.pem"), `${read("server.key")}${read("server.pem")}`);
  return {
    ca: read("ca.pem"),
    otherCa: read("other.pem"),
    clientCert: read("client.pem"),
    clientKey: read("client.key"),
  };
}

function start(name: string, image: string, dir: string, { config, flags, heapMib }: Server, more: string[]): void {
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "zoo.cfg"), `${[...BASE, "admin.enableServer=false", ...config].join("\n")}\n`);
  // This folder takes the place of the image's own, where the configuration of its log is.
  writeFileSync(
    join(dir, name, "logback.xml"),
    '<configuration><appender name="OUT" class="ch.qos.logback.core.ConsoleAppender"><encoder><pattern>%-5p %m%n</pattern></encoder></appender><root level="WARN"><appender-ref ref="OUT"/></root></configuration>\n',
  );
  docker(
    ...["run", "--detach", "--name", `${PREFIX}-${name}`, "--memory", `${heapMib + 260}m`],
    ...["--publish", `127.0.0.1::${PLAIN}`, "--publish", `127.0.0.1::${SECURE}`],
    ...["--volume", `${join(dir, name)}:/conf:ro`, "--volume", `${dir}:/live:ro`],
    ...["--env", `JVMFLAGS=-Xmx${heapMib}m -Dzookeeper.4lw.commands.whitelist=* ${flags}`, ...more, image],
  );
}

const portOf = (name: string, port: number): number =>
  Number(docker("port", `${PREFIX}-${name}`, `${port}/tcp`).split("\n")[0]?.split(":").at(-1));

async function serving(name: string): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  const port = portOf(name, PLAIN);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    const state = await word(port, "srvr").catch(() => "");
    if (state.includes("Mode: ")) return;
    if (Date.now() > end)
      throw new Error(`${name} was not ready:\n${docker("logs", "--tail", "20", `${PREFIX}-${name}`)}`);
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function imageOf(version: string): string {
  const digest = DIGESTS[version];
  if (digest === undefined) throw new Error(`no image is pinned for ZooKeeper ${version}`);
  return `zookeeper@${digest}`;
}

/** Starts the release `version`, with what it needs in `dir`. */
export async function startStack(version: string, dir: string): Promise<Stack> {
  const image = imageOf(version);
  stopStack();
  const certificates = makeCertificates(dir);
  writeFileSync(
    join(dir, "jaas.conf"),
    `Server {\n  org.apache.zookeeper.server.auth.DigestLoginModule required\n  user_alice="${PASSWORDS.alice}"\n  user_жук="${PASSWORDS.жук}";\n};\n`,
  );
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "server.store.pem"), 0o644);
  for (const name of NAMES)
    start(name, image, dir, { ...SERVERS[name], config: [`clientPort=${PLAIN}`, ...SERVERS[name].config] }, [
      "--cpus",
      name === "main" ? "1.4" : "0.2",
    ]);
  await Promise.all(NAMES.map(serving));
  const ports = Object.fromEntries(NAMES.map((name) => [name, portOf(name, PLAIN)])) as Record<ServerName, number>;
  const tlsPorts = { main: portOf("main", SECURE), certified: portOf("certified", SECURE) };
  return { version, ports, passwords: PASSWORDS, tlsPorts, ...certificates };
}

/** Starts an ensemble of three, whose members serve reads where they have no majority. */
export async function startEnsemble(version: string, dir: string): Promise<Ensemble> {
  const image = imageOf(version);
  stopStack();
  chmodSync(dir, 0o755);
  docker("network", "create", NETWORK);
  const config = MEMBERS.map((id) => `server.${id}=${PREFIX}-${id}:2888:3888;${PLAIN}`);
  for (const id of MEMBERS) {
    const more = ["--cpus", "0.6", "--network", NETWORK, "--env", `ZOO_MY_ID=${id}`];
    start(id, image, dir, { config, flags: "-Dreadonlymode.enabled=true", heapMib: 300 }, more);
  }
  await Promise.all(MEMBERS.map(serving));
  return { version, members: MEMBERS.map((id) => ({ container: `${PREFIX}-${id}`, port: portOf(id, PLAIN) })) };
}
