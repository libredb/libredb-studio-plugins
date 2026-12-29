/**
 * The live check's servers: one release, pinned by digest, first as a standalone that asks for a sign-in, then as two
 * brokers and a proxy in one container, with ports that Docker chooses on this machine alone. The secret, the tokens
 * and the certificates are made for the run. Everything it starts is removed by `stopStack`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const DIGESTS: Readonly<Record<string, string>> = {
  "4.0.15": "sha256:114e7dce01eddd86dd0bbff3f6cabda729be804bbe72952a0aa9458388c6c048",
  "4.2.6": "sha256:43180c5fd18e848e406c9da7e098898c0a092858d33d5b858bd04f2606abd8d3",
  "5.0.2": "sha256:76f97de0c6a2935f7744a9eadad4e78d17d30c8e57c6bd51712a388a70140c40",
};
export const VERSIONS = ["5.0.2", "4.2.6", "4.0.15"];
/** The one whose image has a Java compiler and the oldest client library beside it, for the messages of every release. */
const COMPILES = "4.0.15";

/** Another prefix lets two runs share one machine. */
const NAME = `${process.env.LIBREDB_LIVE_PULSAR_PREFIX ?? "libredb-pulsar-live"}-server`;
const START_TIMEOUT_MS = 180_000;
const ROLES = ["admin", "tenant", "consumer", "producer", "topical", "nobody"] as const;
export type Role = (typeof ROLES)[number];

export interface Standalone {
  readonly version: string;
  readonly port: number;
  readonly tlsPort: number;
  readonly tokens: Readonly<Record<Role | "expired" | "wrong", string>>;
  readonly basicPassword: string;
  readonly ca: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

/** The ports of two brokers and of the proxy before them. */
export interface Pair {
  readonly one: number;
  readonly two: number;
  readonly proxy: number;
}

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", timeout: 120_000 });

export function stopStack(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

const imageOf = (version: string): string => {
  const digest = DIGESTS[version];
  if (digest === undefined) throw new Error(`no image is pinned for Pulsar ${version}`);
  return `apachepulsar/pulsar@${digest}`;
};

const portOf = (inside: number): number =>
  Number(docker("port", NAME, `${inside}/tcp`).split("\n")[0]?.split(":").at(-1));

async function untilAnswered(port: number, where: string, headers: Record<string, string> = {}): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const ready = await fetch(`http://127.0.0.1:${port}/admin/v2/${where}`, { headers, redirect: "manual" }).then(
      ({ status }) => status === 200,
      () => false,
    );
    if (ready) return;
    if (Date.now() > end) throw new Error(`the server was not ready:\n${docker("logs", "--tail", "30", NAME)}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Compiles the messages' source (Seed.java) into `classes`, with the compiler and the client library of an image. */
export function compileSeed(classes: string): void {
  mkdirSync(classes);
  chmodSync(classes, 0o777);
  docker(
    ...["run", "--rm", "--name", `${NAME}-compiles`, "--cpus", "2", "--memory", "768m", "--network", "none"],
    ...["--volume", `${path.join(import.meta.dir, "Seed.java")}:/seed/Seed.java:ro`, "--volume", `${classes}:/classes`],
    ...["--entrypoint", "bash", imageOf(COMPILES), "-c"],
    "javac --release 17 -proc:none -nowarn -cp '/pulsar/lib/*' -d /classes /seed/Seed.java",
  );
}

/** Runs the compiled messages' source in the standalone, as the superuser. */
export function runSeed(): string {
  return docker(...["exec", NAME, "java", "-Xmx256m", "-Dlog4j2.level=ERROR", "-cp", "/classes:/pulsar/lib/*", "Seed"]);
}

function signer(secret: Buffer): (role: string, claims?: object) => string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return (sub, claims = {}) => {
    const text = `${part({ alg: "HS256" })}.${part({ sub, ...claims })}`;
    return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
  };
}

/** An authority and what it signed: the server's certificate, and one of a client whose name is the role `tenant`. */
function makeCertificates(dir: string): Pick<Standalone, "ca" | "clientCert" | "clientKey"> {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", name];
  openssl("req", "-x509", ...key("ca.key"), "-out", "ca.pem", "-days", "2", "-subj", "/CN=live ca");
  writeFileSync(path.join(dir, "extension"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  for (const [name, subject] of [
    ["server", "localhost"],
    ["client", "tenant"],
  ] as const) {
    openssl("req", ...key(`${name}.key`), "-out", `${name}.csr`, "-subj", `/CN=${subject}`);
    const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "extension"];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signed, "-out", `${name}.pem`);
  }
  const read = (name: string) => openssl(name.endsWith("key") ? "pkey" : "x509", "-in", name);
  return { ca: read("ca.pem"), clientCert: read("client.pem"), clientKey: read("client.key") };
}

/** Starts the release `version` by itself, with what it needs in `dir` and the compiled messages in `classes`. */
export async function startStandalone(version: string, dir: string, classes: string): Promise<Standalone> {
  stopStack();
  const secret = randomBytes(32);
  const token = signer(secret);
  const tokens = {
    ...(Object.fromEntries(ROLES.map((role) => [role, token(role)])) as Record<Role, string>),
    expired: token("admin", { exp: Math.floor(Date.now() / 1_000) - 60 }),
    wrong: signer(randomBytes(32))("admin"),
  };
  const basicPassword = `live-${randomBytes(8).toString("hex")}`;
  const hashed = execFileSync("openssl", ["passwd", "-apr1", basicPassword], { encoding: "utf8" });
  const certificates = makeCertificates(dir);
  const provider = "org.apache.pulsar.broker.authentication.AuthenticationProvider";
  const settings = [
    "authenticationEnabled=true",
    "authorizationEnabled=true",
    `authenticationProviders=${provider}Token,${provider}Tls,${provider}Basic`,
    "tokenSecretKey=file:///live/secret.key",
    "basicAuthConf=file:///live/htpasswd",
    "superUserRoles=admin",
    "brokerClientAuthenticationPlugin=org.apache.pulsar.client.impl.auth.AuthenticationToken",
    `brokerClientAuthenticationParameters=token:${tokens.admin}`,
    "webServicePortTls=8443",
    "tlsCertificateFilePath=/live/server.pem",
    "tlsKeyFilePath=/live/server.key",
    "tlsTrustCertsFilePath=/live/ca.pem",
    "transactionCoordinatorEnabled=true",
    // What the settings of a topic let go of goes within seconds, and not within minutes.
    "brokerDeleteInactiveTopicsFrequencySeconds=5",
    "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds=5",
    "retentionCheckIntervalInSeconds=5",
    "messageExpiryCheckIntervalInMinutes=1",
  ];
  writeFileSync(path.join(dir, "secret.key"), secret);
  writeFileSync(path.join(dir, "admin.token"), tokens.admin);
  writeFileSync(path.join(dir, "htpasswd"), `basic-user:${hashed}`);
  writeFileSync(path.join(dir, "settings"), `${settings.join("\n")}\n`);
  writeFileSync(
    path.join(dir, "start.sh"),
    `cd /pulsar; echo >> conf/standalone.conf
while IFS= read -r line; do sed -i "s|^#* *\${line%%=*}=.*||" conf/standalone.conf; echo "$line" >> conf/standalone.conf; done < /live/settings
exec bin/pulsar standalone -nfw -nss
`,
  );
  // The server runs as a user of its own.
  execFileSync("chmod", ["-R", "a+rX", dir]);
  docker(
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "1800m"],
    ...["--publish", "127.0.0.1::8080", "--publish", "127.0.0.1::8443"],
    ...["--env", "PULSAR_MEM=-Xms256m -Xmx640m -XX:MaxDirectMemorySize=512m"],
    ...["--volume", `${dir}:/live:ro`, "--volume", `${classes}:/classes:ro`],
    ...["--entrypoint", "bash", imageOf(version), "/live/start.sh"],
  );
  const port = portOf(8_080);
  await untilAnswered(port, "namespaces/public/default", { authorization: `Bearer ${tokens.admin}` });
  return { version, port, tlsPort: portOf(8_443), tokens, basicPassword, ...certificates };
}

const PAIR = `cd /pulsar
put() { sed -i "s|^#* *\${2%%=*}=.*||" "$1"; echo >> "$1"; echo "$2" >> "$1"; }
ready() { until (echo > "/dev/tcp/127.0.0.1/$1") 2>/dev/null; do sleep 0.3; done; }
export PULSAR_GC=-XX:+UseSerialGC BOOKIE_GC=-XX:+UseSerialGC
META=zk:127.0.0.1:2181
put conf/zookeeper.conf admin.enableServer=false
PULSAR_MEM="-Xms64m -Xmx128m" bin/pulsar zookeeper > /tmp/zookeeper.log 2>&1 &
ready 2181; sleep 1
PULSAR_MEM="-Xmx128m" bin/pulsar initialize-cluster-metadata --cluster pair --metadata-store $META --configuration-metadata-store $META --web-service-url http://broker-one.test:8080,broker-two.test:8081 --broker-service-url pulsar://broker-one.test:6650,broker-two.test:6651 > /tmp/init.log 2>&1
for line in zkServers=127.0.0.1:2181 metadataServiceUri=zk+hierarchical://127.0.0.1:2181/ledgers prometheusStatsHttpPort=8100 httpServerEnabled=false allowLoopback=true advertisedAddress=127.0.0.1 diskUsageThreshold=0.99 diskUsageWarnThreshold=0.99 dbStorage_writeCacheMaxSizeMb=16 dbStorage_readAheadCacheMaxSizeMb=16; do put conf/bookkeeper.conf "$line"; done
BOOKIE_MEM="-Xms64m -Xmx256m -XX:MaxDirectMemorySize=256m" bin/pulsar bookie > /tmp/bookie.log 2>&1 &
ready 3181
number=0
for broker in one two; do
  file=conf/broker-$broker.conf; cp conf/broker.conf $file
  for line in clusterName=pair metadataStoreUrl=$META configurationMetadataStoreUrl=$META advertisedAddress=broker-$broker.test webServicePort=$((8080 + number)) brokerServicePort=$((6650 + number)) managedLedgerDefaultEnsembleSize=1 managedLedgerDefaultWriteQuorum=1 managedLedgerDefaultAckQuorum=1 managedLedgerCacheSizeMB=16 numIOThreads=2 numHttpServerThreads=16 subscriptionExpirationTimeMinutes=60; do put $file "$line"; done
  PULSAR_BROKER_CONF=$file PULSAR_MEM="-Xms128m -Xmx384m -XX:MaxDirectMemorySize=256m" bin/pulsar broker > /tmp/broker-$broker.log 2>&1 &
  number=$((number + 1))
done
for line in metadataStoreUrl=$META configurationMetadataStoreUrl=$META clusterName=pair servicePort=6660 webServicePort=8090; do put conf/proxy.conf "$line"; done
PULSAR_MEM="-Xms64m -Xmx192m -XX:MaxDirectMemorySize=128m" bin/pulsar proxy > /tmp/proxy.log 2>&1 &
wait
`;

/** Starts two brokers of the release `version` and a proxy before them, which ask for no sign-in. */
export async function startPair(version: string, dir: string): Promise<Pair> {
  stopStack();
  writeFileSync(path.join(dir, "pair.sh"), PAIR);
  docker(
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "2600m"],
    ...["--add-host", "broker-one.test:127.0.0.1", "--add-host", "broker-two.test:127.0.0.1"],
    ...[8_080, 8_081, 8_090].flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
    ...["--volume", `${path.join(dir, "pair.sh")}:/pair.sh:ro`, "--entrypoint", "bash", imageOf(version), "/pair.sh"],
  );
  const pair = { one: portOf(8_080), two: portOf(8_081), proxy: portOf(8_090) };
  for (const port of Object.values(pair)) {
    // oxlint-disable-next-line no-await-in-loop -- they start one behind the other.
    await untilAnswered(port, "clusters");
  }
  return pair;
}
