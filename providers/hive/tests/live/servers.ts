/**
 * The live check's servers, one product at a time, each an image pinned by digest, in containers of this check's own
 * names on a network of their own, with ports that Docker chooses on this machine alone. What runs at once stays
 * within 2 CPUs and about 3 GB.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HIVE_IMAGE = "apache/hive@sha256:b19bb5bd01f233a3f99d941ebf08acaff68c55911dd5fa42ea03928e51860b91";
const KYUUBI_IMAGE = "apache/kyuubi@sha256:aa718caaac550643ae1dcce1724a2c7bdca3ab99ccf30232aa898c682b763f8d";
const LDAP_IMAGE = "glauth/glauth@sha256:b3efd79fc32ac626ad1b18e36ab42fac2e2ac662454582fdfa21cc82efab786b";
/** Impala 4.5.3: its metastore, statestored, catalogd and impalad. */
const IMPALA_IMAGES = {
  metastore: "apache/impala@sha256:ad5a3ecff14dcba209f5abd68a6c9b08fcfddf97c3a6ee3aaee0ebf76267b159",
  statestored: "apache/impala@sha256:008b3dbf73578dc646e65fe3ecb005b4958cda3a52b46a87573ff9fe924d2bcb",
  catalogd: "apache/impala@sha256:f5316dfd6063742176513d6cbb53ebb31b302a43dcca9db76eb8870589fde604",
  impalad: "apache/impala@sha256:57ffdca660ce82a57ff8bc5865dcecf05aba988760f0aecf34e8b533325ced0b",
};

export type ProductName = "hive" | "impala" | "kyuubi";
/**
 * `open` checks no password, `nosasl` takes no login at all, and `ldap` checks a password, on Hive and Impala over TLS.
 * `guarded` is Hive that checks no password but what each user may do.
 */
export type Login = "open" | "nosasl" | "ldap" | "guarded";

export interface LiveServer {
  readonly product: ProductName;
  readonly login: Login;
  readonly binaryPort: number;
  readonly httpPort: number;
  /** Where the server shows what runs on it, where it has such a page. */
  readonly viewPort: number | undefined;
}

export interface Certificates {
  readonly ca: string;
  readonly otherCa: string;
}

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_HIVE_PREFIX ?? "libredb-hive-live";
const NETWORK = `${PREFIX}-net`;
const WAREHOUSE = `${PREFIX}-warehouse`;
const named = (name: string): string => `${PREFIX}-${name}`;
const CONTAINERS = ["hive", "kyuubi", "impalad", "catalogd", "statestored", "metastore", "ldap"].map(named);
const START_TIMEOUT_MS = 180_000;

/** The one user the directory knows, and the password it was given for this run. */
export const LDAP_USER = "ann";
export const LDAP_PASSWORD = randomBytes(12).toString("hex");

const files = mkdtempSync(join(tmpdir(), "hive-live-servers-"));
chmodSync(files, 0o755);

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" });

function quietly(...args: string[]): void {
  try {
    execFileSync("docker", args, { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

/** Removes every container, the volume and the network of this check. */
export function stopServers(): void {
  for (const name of CONTAINERS) quietly("rm", "--force", "--volumes", name);
  quietly("volume", "rm", WAREHOUSE);
  quietly("network", "rm", NETWORK);
}

export function removeFiles(): void {
  rmSync(files, { recursive: true, force: true });
}

/** An authority with the server's certificate, and an authority that signed nothing. */
export function makeCertificates(): Certificates {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: files, stdio: "ignore" });
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"];
  const forServer = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  openssl(...request, ...forServer, "-keyout", "key.pem", "-out", "ca.pem");
  openssl(...request, "-subj", "/CN=other", "-keyout", "other.key", "-out", "other.pem");
  openssl("pkcs12", "-export", "-in", "ca.pem", "-inkey", "key.pem", "-out", "server.p12", "-passout", "pass:changeit");
  // Each server runs as a user of its own image.
  for (const name of ["key.pem", "ca.pem", "server.p12"]) chmodSync(join(files, name), 0o644);
  const read = (name: string) => readFileSync(join(files, name), "utf8");
  return { ca: read("ca.pem"), otherCa: read("other.pem") };
}

function configuration(properties: Readonly<Record<string, string>>): string {
  const lines = Object.entries(properties).map(
    ([name, value]) => `  <property><name>${name}</name><value>${value}</value></property>`,
  );
  return ['<?xml version="1.0"?>', "<configuration>", ...lines, "</configuration>", ""].join("\n");
}

function write(name: string, text: string): string {
  const path = join(files, name);
  writeFileSync(path, text, { mode: 0o644 });
  return path;
}

interface Limits {
  readonly cpus: string;
  readonly memory: string;
}

function run(name: string, { cpus, memory }: Limits, image: string, options: string[], command: string[] = []): void {
  const limits = ["--cpus", cpus, "--memory", memory, "--memory-swap", memory];
  docker("run", "--detach", "--name", named(name), "--network", NETWORK, ...limits, ...options, image, ...command);
}

function portOf(name: string, port: number): number {
  return Number(docker("port", named(name), String(port)).split("\n")[0]?.split(":").at(-1));
}

const published = (...ports: number[]): string[] => ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]);

/** Waits until `ready` holds of the container's log, or says how the container ended. */
async function until(name: string, ready: (log: string) => boolean): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const log = execFileSync("sh", ["-c", `docker logs ${named(name)} 2>&1`], {
      encoding: "utf8",
      maxBuffer: 256 * 1_048_576,
    });
    if (ready(log)) return;
    const running = docker("inspect", "--format", "{{.State.Running}}", named(name)).trim() === "true";
    if (!running || Date.now() > end) throw new Error(`${name} did not start:\n${log.slice(-4_000)}`);
    // oxlint-disable-next-line no-await-in-loop -- each turn reads the log again.
    await Bun.sleep(1_000);
  }
}

/** Whether something in the container listens on `port`. */
function listens(name: string, port: number): boolean {
  const pattern = `:${port.toString(16).toUpperCase().padStart(4, "0")} .* 0A`;
  try {
    docker("exec", named(name), "sh", "-c", `grep -q '${pattern}' /proc/net/tcp /proc/net/tcp6`);
    return true;
  } catch {
    return false;
  }
}

async function startDirectory(): Promise<void> {
  // The directory takes a bcrypt text in hexadecimal digits.
  const hashed = Buffer.from(Bun.password.hashSync(LDAP_PASSWORD, { algorithm: "bcrypt", cost: 4 })).toString("hex");
  const config = write(
    "ldap.cfg",
    `[ldap]
  enabled = true
  listen = "0.0.0.0:3893"
[ldaps]
  enabled = false
[backend]
  datastore = "config"
  baseDN = "dc=example,dc=com"
[[groups]]
  name = "data"
  gidnumber = 5501
[[users]]
  name = "${LDAP_USER}"
  uidnumber = 5001
  primarygroup = 5501
  passbcrypt = "${hashed}"
`,
  );
  const mount = ["--volume", `${config}:/app/config/config.cfg:ro`, "--network-alias", "ldap"];
  run("ldap", { cpus: "0.1", memory: "64m" }, LDAP_IMAGE, mount);
  await until("ldap", (log) => /listening/i.test(log));
}

const HIVE_LOGINS: Readonly<Record<Login, Readonly<Record<string, string>>>> = {
  open: {},
  guarded: {
    "hive.security.authorization.enabled": "true",
    "hive.security.authorization.manager":
      "org.apache.hadoop.hive.ql.security.authorization.plugin.sqlstd.SQLStdHiveAuthorizerFactory",
    "hive.security.authenticator.manager": "org.apache.hadoop.hive.ql.security.SessionStateUserAuthenticator",
  },
  nosasl: { "hive.server2.authentication": "NOSASL" },
  ldap: {
    "hive.server2.authentication": "LDAP",
    "hive.server2.authentication.ldap.url": "ldap://ldap:3893",
    "hive.server2.authentication.ldap.userDNPattern": "cn=%s,ou=data,dc=example,dc=com",
    "hive.server2.use.SSL": "true",
    "hive.server2.keystore.path": "/files/server.p12",
    "hive.server2.keystore.type": "PKCS12",
    "hive.server2.keystore.password": "changeit",
  },
};

async function startHive(login: Login): Promise<LiveServer> {
  const site = write(
    "hive-site.xml",
    configuration({
      "hive.server2.transport.mode": "all",
      "hive.server2.thrift.port": "10000",
      "hive.server2.thrift.http.port": "10001",
      "hive.server2.enable.doAs": "false",
      "hive.execution.engine": "tez",
      "tez.local.mode": "true",
      "tez.runtime.optimize.local.fetch": "true",
      "hive.tez.exec.inplace.progress": "false",
      "hive.exec.scratchdir": "/opt/hive/scratch",
      "hive.user.install.directory": "/opt/hive/install",
      "hive.metastore.warehouse.dir": "/opt/hive/data/warehouse",
      "hive.support.concurrency": "true",
      "hive.txn.manager": "org.apache.hadoop.hive.ql.lockmgr.DbTxnManager",
      "hive.compactor.initiator.on": "false",
      "metastore.metastore.event.db.notification.api.auth": "false",
      ...HIVE_LOGINS[login],
    }),
  );
  run("hive", { cpus: "1.9", memory: "3g" }, HIVE_IMAGE, [
    ...published(10_000, 10_001),
    ...["--env", "SERVICE_NAME=hiveserver2", "--env", "SERVICE_OPTS=-Xmx2G"],
    ...["--env", "HIVE_CUSTOM_CONF_DIR=/conf-of-check"],
    ...["--volume", `${site}:/conf-of-check/hive-site.xml:ro`],
    ...["--volume", `${join(files, "server.p12")}:/files/server.p12:ro`],
  ]);
  await until("hive", (log) => log.includes("Hive Session ID") && listens("hive", 10_000) && listens("hive", 10_001));
  return {
    product: "hive",
    login,
    binaryPort: portOf("hive", 10_000),
    httpPort: portOf("hive", 10_001),
    viewPort: undefined,
  };
}

async function startKyuubi(login: Login): Promise<LiveServer> {
  const directory = [
    "kyuubi.authentication=LDAP",
    "kyuubi.authentication.ldap.url=ldap://ldap:3893",
    "kyuubi.authentication.ldap.userDNPattern=cn=%s,ou=data,dc=example,dc=com",
  ];
  const defaults = write(
    "kyuubi-defaults.conf",
    [
      ...(login === "ldap" ? directory : ["kyuubi.authentication=NONE"]),
      "kyuubi.frontend.bind.host=0.0.0.0",
      "kyuubi.frontend.protocols=THRIFT_BINARY,THRIFT_HTTP,REST",
      "kyuubi.frontend.thrift.binary.bind.port=10009",
      "kyuubi.frontend.thrift.http.bind.port=10010",
      "kyuubi.frontend.rest.bind.port=10099",
      "kyuubi.engine.share.level=SERVER",
      "spark.master=local[2]",
      "spark.driver.memory=1g",
      "spark.ui.enabled=false",
      "spark.sql.shuffle.partitions=2",
      "spark.sql.catalogImplementation=hive",
      // Spark refuses to write a date before 1900 to Parquet until it is told how.
      "spark.sql.parquet.datetimeRebaseModeInWrite=CORRECTED",
      "spark.sql.warehouse.dir=/tmp/warehouse",
      "spark.hadoop.javax.jdo.option.ConnectionURL=jdbc:derby:;databaseName=/tmp/metastore_db;create=true",
      "",
    ].join("\n"),
  );
  const environment = write("kyuubi-env.sh", 'export KYUUBI_JAVA_OPTS="-Xmx500m"\n');
  run("kyuubi", { cpus: "1.9", memory: "3g" }, KYUUBI_IMAGE, [
    ...published(10_009, 10_010, 10_099),
    ...["--volume", `${defaults}:/opt/kyuubi/conf/kyuubi-defaults.conf:ro`],
    ...["--volume", `${environment}:/opt/kyuubi/conf/kyuubi-env.sh:ro`],
  ]);
  await until("kyuubi", () => [10_009, 10_010, 10_099].every((port) => listens("kyuubi", port)));
  return {
    product: "kyuubi",
    login,
    binaryPort: portOf("kyuubi", 10_009),
    httpPort: portOf("kyuubi", 10_010),
    viewPort: portOf("kyuubi", 10_099),
  };
}

const IMPALA_LOG = ["-redirect_stdout_stderr=false", "-logtostderr"];

function impalaConfiguration(): string {
  return write(
    "impala-site.xml",
    configuration({
      "hive.metastore.dml.events": "true",
      "hive.metastore.event.db.notification.api.auth": "false",
      "hive.metastore.uris": "thrift://metastore:9083",
      "hive.metastore.warehouse.dir": "/user/hive/warehouse/managed",
      "hive.metastore.warehouse.external.dir": "/user/hive/warehouse/external",
      "hive.support.concurrency": "true",
      "hive.txn.manager": "org.apache.hadoop.hive.ql.lockmgr.DbTxnManager",
      "javax.jdo.option.ConnectionDriverName": "org.apache.derby.jdbc.EmbeddedDriver",
      "javax.jdo.option.ConnectionURL": "jdbc:derby:;databaseName=/var/lib/hive/metastore/metastore_db;create=true",
      "hive.stats.autogather": "false",
    }),
  );
}

async function startImpalad(login: Login): Promise<LiveServer> {
  const directory = [
    "--enable_ldap_auth=true",
    "--ldap_uri=ldap://ldap:3893",
    "--ldap_passwords_in_clear_ok=true",
    "--ldap_bind_pattern=cn=#UID,ou=data,dc=example,dc=com",
    "--ssl_server_certificate=/files/ca.pem",
    "--ssl_private_key=/files/key.pem",
  ];
  const options = [
    ...published(21_050, 28_000, 25_000),
    ...["--hostname", "impalad-1", "--env", "JAVA_TOOL_OPTIONS=-Xmx300m"],
    ...["--volume", `${join(files, "impala-site.xml")}:/opt/impala/conf/hive-site.xml:ro`],
    ...["--volume", `${WAREHOUSE}:/user/hive/warehouse`, "--volume", `${files}:/files:ro`],
  ];
  run("impalad", { cpus: "0.8", memory: "1300m" }, IMPALA_IMAGES.impalad, options, [
    ...IMPALA_LOG,
    "-default_query_options=default_file_format=parquet,default_transactional_type=insert_only",
    ...["-mem_limit=900mb", "-mem_limit_includes_jvm=false"],
    ...["-state_store_host=statestored", "-catalog_service_host=catalogd"],
    ...(login === "ldap" ? directory : []),
  ]);
  await until("impalad", (log) => log.includes("Impala has started"));
  return {
    product: "impala",
    login,
    binaryPort: portOf("impalad", 21_050),
    httpPort: portOf("impalad", 28_000),
    viewPort: portOf("impalad", 25_000),
  };
}

async function startImpala(login: Login): Promise<LiveServer> {
  docker("volume", "create", WAREHOUSE);
  const site = impalaConfiguration();
  const warehouse = ["--volume", `${WAREHOUSE}:/user/hive/warehouse`];
  const impalaSite = ["--volume", `${site}:/opt/impala/conf/hive-site.xml:ro`];
  const metastore = [
    ...["--network-alias", "metastore", "--env", "HADOOP_HEAPSIZE=400"],
    ...["--volume", `${WAREHOUSE}:/var/lib/hive`, ...warehouse],
    ...["--volume", `${site}:/opt/hive/conf/hive-site.xml:ro`],
  ];
  run("metastore", { cpus: "0.6", memory: "800m" }, IMPALA_IMAGES.metastore, metastore, ["hms"]);
  await until("metastore", () => listens("metastore", 9_083));
  const statestored = ["--network-alias", "statestored"];
  run("statestored", { cpus: "0.1", memory: "150m" }, IMPALA_IMAGES.statestored, statestored, IMPALA_LOG);
  const catalogd = [
    ...["--network-alias", "catalogd", "--hostname", "catalogd", "--env", "JAVA_TOOL_OPTIONS=-Xmx320m"],
    ...impalaSite,
    ...warehouse,
  ];
  run("catalogd", { cpus: "0.4", memory: "750m" }, IMPALA_IMAGES.catalogd, catalogd, [
    ...IMPALA_LOG,
    "-hms_event_polling_interval_s=1",
    "-state_store_host=statestored",
  ]);
  // The functions the check makes come from a library of the metastore's own image.
  const copy = "cp /opt/hive/lib/hive-exec*.jar /user/hive/warehouse/hive-exec.jar";
  docker("exec", named("metastore"), "sh", "-c", copy);
  return startImpalad(login);
}

/** Starts a product with one kind of login. */
export async function startServer(product: ProductName, login: Login): Promise<LiveServer> {
  stopServers();
  docker("network", "create", NETWORK);
  if (login === "ldap") await startDirectory();
  if (product === "hive") return startHive(login);
  if (product === "kyuubi") return startKyuubi(login);
  return startImpala(login);
}
