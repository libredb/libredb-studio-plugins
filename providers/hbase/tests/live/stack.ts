/**
 * The live check's server: one container with a standalone HBase of one release and three REST servers in front of it,
 * one in the clear, one with TLS and one that was started read-only. Its ports are chosen by Docker on this machine
 * alone, and it resolves no name of the network. Certificates are made for the run. Everything it starts and the image
 * it builds are removed by `stopStack`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVES, archiveOf } from "./archives";
import { type Server, serverAt } from "./server";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_HBASE_PREFIX ?? "libredb-hbase-live";
const NAME = `${PREFIX}-one`;
const START_TIMEOUT_MS = 120_000;
const [PLAIN, SECURE, READ_ONLY] = [8_080, 8_081, 8_082];

export interface Certificates {
  readonly ca: string;
  readonly otherCa: string;
}

export interface Stack extends Certificates {
  readonly version: string;
  readonly port: number;
  readonly tlsPort: number;
  /** Of the REST server that was started with `-ro`. */
  readonly readOnlyPort: number;
}

export const docker = (args: readonly string[], input?: string): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", ...(input === undefined ? {} : { input }) }).trim();

export function stopStack(): void {
  if (docker(["ps", "--all", "--quiet", "--filter", `name=^${NAME}$`]) !== "") {
    docker(["rm", "--force", "--volumes", NAME]);
  }
  const images = docker(["images", "--quiet", PREFIX]);
  if (images !== "") docker(["rmi", "--force", ...new Set(images.split("\n"))]);
}

/** Two authorities, and a certificate of the first in the form the server reads, with the word that opens it. */
function makeCertificates(dir: string, word: string): Certificates {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", name];
  for (const name of ["ca", "other"]) {
    openssl("req", "-x509", ...key(`${name}.key`), "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=live ${name}`);
  }
  openssl("req", ...key("server.key"), "-out", "server.csr", "-subj", "/CN=localhost");
  writeFileSync(join(dir, "extension"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "extension"];
  openssl("x509", "-req", "-in", "server.csr", ...signed, "-out", "server.pem");
  const pair = ["-in", "server.pem", "-inkey", "server.key", "-passout", `pass:${word}`];
  openssl("pkcs12", "-export", ...pair, "-out", "server.p12");
  const read = (name: string) => openssl("x509", "-in", name);
  return { ca: read("ca.pem"), otherCa: read("other.pem") };
}

async function ready(server: Server, targets: readonly string[]): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (const target of targets) {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
      const answer = await server.ask("GET", target).catch(() => undefined);
      if (answer?.status === 200) break;
      if (Date.now() > end) throw new Error(`HBase was not ready:\n${docker(["logs", "--tail", "20", NAME])}`);
      // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

/** Runs `lines` in the shell of HBase itself. */
export function shell(lines: readonly string[]): string {
  const told = docker(
    ["exec", "-i", "-e", "HBASE_HEAPSIZE=256m", NAME, "/opt/hbase/bin/hbase", "shell", "-n"],
    `${lines.join("\n")}\n`,
  );
  if (/^ERROR/m.test(told)) throw new Error(`the shell refused a line:\n${told.slice(-600)}`);
  return told;
}

async function build(version: string): Promise<string> {
  const sum = await archiveOf(version);
  const image = `${PREFIX}:${version}`;
  docker([
    ...["build", "--quiet", "--tag", image, "--build-context", `archives=${ARCHIVES}`],
    ...["--build-arg", `VERSION=${version}`, "--build-arg", `SHA512=${sum}`, join(import.meta.dir, "image")],
  ]);
  return image;
}

/** Starts another REST server of the container, with further settings. */
function startRest(port: number, args: readonly string[], settings: Readonly<Record<string, string>>): void {
  const properties = Object.entries(settings).map(
    ([name, value]) => `<property><name>${name}</name><value>${value}</value></property>`,
  );
  const conf = `/data/conf-${port}`;
  const site = `s#</configuration>#${properties.join("")}</configuration>#`;
  docker([
    ...["exec", "--detach", "-e", "HBASE_HEAPSIZE=192m", "-e", "HBASE_OPTS=-XX:+UseSerialGC", NAME, "bash", "-c"],
    `cp -r /opt/hbase/conf ${conf} && sed -i '${site}' ${conf}/hbase-site.xml &&
     exec /opt/hbase/bin/hbase --config ${conf} rest start -p ${port} ${args.join(" ")} > /data/logs/${port}.out 2>&1`,
  ]);
}

/** Starts the release `version` with what it needs in `dir`, and fills it with `seed` before the other two servers. */
export async function startStack(
  version: string,
  dir: string,
  seed: (server: Server) => Promise<void>,
): Promise<Stack> {
  stopStack();
  const word = randomUUID();
  const certificates = makeCertificates(dir, word);
  // The server in the container is another user, and the folder is the run's own.
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "server.p12"), 0o644);
  const image = await build(version);
  docker([
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "2560m", "--dns", "127.0.0.1"],
    ...[PLAIN, SECURE, READ_ONLY].flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
    ...["--volume", `${join(dir, "server.p12")}:/live/server.p12:ro`, image],
  ]);
  const portOf = (port: number): number =>
    Number(
      docker(["port", NAME, `${port}/tcp`])
        .split("\n")[0]
        ?.split(":")
        .at(-1),
    );
  const server = serverAt(portOf(PLAIN));
  await ready(server, ["/version/cluster", "/namespaces/default/tables"]);
  await seed(server);
  startRest(READ_ONLY, ["-ro"], {});
  startRest(SECURE, [], {
    "hbase.rest.ssl.enabled": "true",
    "hbase.rest.ssl.keystore.store": "/live/server.p12",
    "hbase.rest.ssl.keystore.type": "PKCS12",
    "hbase.rest.ssl.keystore.password": word,
  });
  await ready(serverAt(portOf(READ_ONLY)), ["/version/cluster"]);
  // It speaks no HTTP in the clear, so its log says when it is up.
  const end = Date.now() + START_TIMEOUT_MS;
  while (!docker(["exec", NAME, "cat", `/data/logs/${SECURE}.out`]).includes("Started ServerConnector")) {
    if (Date.now() > end) throw new Error("the REST server with TLS was not ready");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return {
    version,
    port: server.port,
    tlsPort: portOf(SECURE),
    readOnlyPort: portOf(READ_ONLY),
    ...certificates,
  };
}
