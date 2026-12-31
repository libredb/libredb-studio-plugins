/**
 * The live check's server: Apache Ignite of each version the manifest names, from the image the project publishes, by
 * its digest, with the configuration beside this file, and GridGain with the one of its image. An Apache Ignite looks up
 * no name outside its container. One server at a time, within 2 CPUs and 1,800 MB, on a port that Docker chooses on this
 * machine alone. `stopServer` removes it, also after a failed start.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

/** What the server is configured as; `image` is the image's own configuration. */
export type Form = "h2" | "calcite" | "calcite-alone" | "image" | "signed-in" | "tls" | "client-tls";

export interface Server {
  readonly version: string;
  readonly form: Form;
  readonly port: number;
}

/** The authority, the server's pair and the client's, as PEM, for a server with TLS. */
export interface Certificates {
  readonly directory: string;
  readonly ca: string;
  readonly cert: string;
  readonly key: string;
}

const IMAGES: Readonly<Record<string, string>> = {
  "2.16.0": "sha256:9f32983b771957be8956e1855cfd7a649bbb137a6b011702088480f3e37b3aa9",
  "2.18.0": "sha256:57ae83a8ef76bb423e803b082c3ae06a70b1c2ddf43f78440eb7f1f4df79ac93",
};
const IMAGE_3 = "apacheignite/ignite@sha256:c0f43bde84be05974a6cc0d8ee61c4fb46ff5c48749242be5e397fed2c755743";
const GRIDGAIN_IMAGE = "gridgain/community@sha256:8f1dbb024502f151d883080e6fbc1854a26f60e0f767c0d2388ffee1c8d10514";
/** The version of GridGain in that image. */
export const GRIDGAIN = "8.9.41";
/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_IGNITE_PREFIX ?? "libredb-ignite-live";
const START_TIMEOUT_MS = 90_000;
const STORE_PASSWORD = "live-store";

/** The versions of Apache Ignite the manifest states as measured. */
export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

const SWITCHES: Readonly<Record<Form, readonly string[]>> = {
  h2: [],
  calcite: ["-Dcalcite=true"],
  "calcite-alone": ["-Dcalcite=true"],
  image: [],
  "signed-in": ["-Dauth=true"],
  tls: ["-Dtls=server"],
  "client-tls": ["-Dtls=client"],
};

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The Java of the older image makes no keys on an elliptic curve, which it would choose, and short ones without. */
const OLD_JAVA = "-Djdk.tls.server.protocols=TLSv1.2 -Djdk.tls.ephemeralDHKeySize=2048";

let mounted: string | undefined;

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
  if (mounted !== undefined) rmSync(mounted, { recursive: true, force: true });
  mounted = undefined;
}

/** An authority of this run alone, and a certificate for this machine and one for the client, both signed by it. */
function makeCertificates(directory: string): Certificates {
  const openssl = (...args: string[]): void => {
    execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  };
  const store = `pass:${STORE_PASSWORD}`;
  openssl(
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=live ca"],
    ...["-keyout", "ca.key", "-out", "ca.pem"],
  );
  writeFileSync(join(directory, "names"), "subjectAltName=DNS:localhost,IP:127.0.0.1");
  for (const name of ["server", "client"]) {
    openssl(
      ...["req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`],
      ...["-keyout", `${name}.key`, "-out", `${name}.csr`],
    );
    openssl(
      ...["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2"],
      ...["-extfile", "names", "-out", `${name}.pem`],
    );
    openssl(
      ...["pkcs12", "-export", "-inkey", `${name}.key`, "-in", `${name}.pem`, "-passout", store],
      // The older version's Java reads no store of a newer form.
      ...["-keypbe", "PBE-SHA1-3DES", "-certpbe", "PBE-SHA1-3DES", "-macalg", "sha1", "-out", `${name}.p12`],
    );
  }
  execFileSync(
    "keytool",
    [
      "-J-Dkeystore.pkcs12.legacy",
      ...["-importcert", "-noprompt", "-alias", "ca", "-file", "ca.pem"],
      ...["-keystore", "ca.p12", "-storetype", "PKCS12", "-storepass", STORE_PASSWORD],
    ],
    { cwd: directory, stdio: "ignore" },
  );
  for (const file of ["server.p12", "ca.p12"]) chmodSync(join(directory, file), 0o644);
  const read = (file: string): string => readFileSync(join(directory, file), "utf8");
  return { directory, ca: read("ca.pem"), cert: read("client.pem"), key: read("client.key") };
}

/** The configuration of a server, without the first engine where the second is to be alone. */
function configurationOf(form: Form): string {
  const xml = readFileSync(join(import.meta.dir, "node.xml"), "utf8");
  if (form !== "calcite-alone") return xml;
  const first = /\s*<bean class="org\.apache\.ignite\.indexing\.IndexingQueryEngineConfiguration">[^]*?<\/bean>/;
  return xml.replace(first, "");
}

async function untilStarted(told: string): Promise<void> {
  const until = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // GridGain writes its log to the other stream.
    const { stdout, stderr } = spawnSync("docker", ["logs", CONTAINER], { encoding: "utf8" });
    const log = stdout + stderr;
    if (log.includes(told)) return;
    if (Date.now() > until || docker("inspect", "-f", "{{.State.Running}}", CONTAINER).trim() !== "true") {
      throw new Error(`the server did not start: ${log.slice(-3_000)}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- one look after the other until it is there.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

const LIMITS = ["--cpus", "2", "--memory", "1800m", "--memory-swap", "1800m", "--dns", "127.0.0.1"];
const portOf = (port: number): number =>
  Number(docker("port", CONTAINER, `${port}/tcp`).trim().split("\n")[0]!.split(":").at(-1));

/** Starts one server in a zone, empty, and the certificates where it has TLS. */
export async function startServer(
  version: string,
  form: Form,
  zone = "UTC",
): Promise<{ readonly server: Server; readonly certificates: Certificates | undefined }> {
  stopServer();
  const digest = IMAGES[version];
  if (digest === undefined) throw new Error(`no image is pinned for Apache Ignite ${version}`);
  mounted = mkdtempSync(join(tmpdir(), "ignite-live-"));
  chmodSync(mounted, 0o755);
  const certificates = form === "tls" || form === "client-tls" ? makeCertificates(mounted) : undefined;
  writeFileSync(join(mounted, "node.xml"), configurationOf(form));
  const java = version === "2.16.0" ? OLD_JAVA : "";
  const own = form === "image" ? [] : ["-e", "CONFIG_URI=/live/node.xml", "-e", "OPTION_LIBS=ignite-calcite"];
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--hostname", "ignite", ...LIMITS, "-p", "127.0.0.1::10800"],
    ...["-e", `TZ=${zone}`, "-v", `${mounted}:/live:ro`, ...own],
    ...["-e", `JVM_OPTS=-Xms256m -Xmx768m -XX:MaxMetaspaceSize=256m ${SWITCHES[form].join(" ")} ${java}`],
    `apacheignite/ignite@${digest}`,
  );
  await untilStarted("Ignite node started OK");
  return { server: { version, form, port: portOf(10_800) }, certificates };
}

/** Starts a node of GridGain with the configuration of its image. */
export async function startGridGain(): Promise<{ readonly port: number }> {
  stopServer();
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--hostname", "gridgain", ...LIMITS, "-p", "127.0.0.1::10800"],
    ...["-e", "JVM_OPTS=-Xms256m -Xmx768m -XX:MaxMetaspaceSize=256m", GRIDGAIN_IMAGE],
  );
  await untilStarted("Node started :");
  return { port: portOf(10_800) };
}

/** Starts a node of Apache Ignite 3, whose port for clients answers another protocol. */
export async function startVersion3(): Promise<number> {
  stopServer();
  docker("run", "--detach", "--name", CONTAINER, ...LIMITS, "-p", "127.0.0.1::10800", IMAGE_3);
  const port = portOf(10_800);
  const until = Date.now() + START_TIMEOUT_MS;
  // This one writes its log to the other stream.
  const log = (): string => spawnSync("docker", ["logs", CONTAINER], { encoding: "utf8" }).stderr;
  while (!log().includes("Joining the cluster")) {
    if (Date.now() > until) throw new Error(`Apache Ignite 3 did not start: ${log().slice(-2_000)}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return port;
}
