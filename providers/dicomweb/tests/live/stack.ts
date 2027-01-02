/**
 * The live check's archives: Orthanc, and dcm4chee-arc with its directory and its database, each also with a cap of its
 * own on how many rows one answer may have, and the second one also behind its sign-in by OpenID Connect. They start one
 * after the other, in containers of this check's own name with ports that Docker chooses on this machine alone.
 * `stopArchive` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export const MODES = ["orthanc", "orthanc-capped", "dcm4chee", "dcm4chee-capped", "dcm4chee-secured"] as const;
export type Mode = (typeof MODES)[number];

/** The client a connection signs in with for a token. */
export interface Client {
  readonly tokenUrl: string;
  readonly id: string;
  readonly secret: string;
}

export interface Archive {
  readonly mode: Mode;
  /** The product and its version, as the fixtures are named. */
  readonly name: string;
  readonly port: number;
  readonly basePath: string;
  /** The most rows one answer has, where the archive has a cap of its own. */
  readonly cap?: number;
  /** The user and the password the archive asks for. */
  readonly user?: string;
  readonly password?: string;
  readonly client?: Client;
}

/** Another name lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_DICOMWEB_CONTAINER ?? "libredb-dicomweb-live";
const NETWORK = `${PREFIX}-network`;
const [ARCHIVE, DIRECTORY, DATABASE, ISSUER] = [
  `${PREFIX}-archive`,
  `${PREFIX}-ldap`,
  `${PREFIX}-db`,
  `${PREFIX}-keycloak`,
];
const START_TIMEOUT_MS = 300_000;
const CAP = 20;

const docker = (args: readonly string[], input = ""): string =>
  execFileSync("docker", args, { encoding: "utf8", input, maxBuffer: 64 * 1_048_576 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs docker for what may not be there, which a first start and a second stop find so. */
function removing(...args: string[]): void {
  try {
    execFileSync("docker", args, { stdio: "ignore" });
  } catch {
    // It was not there.
  }
}

export function stopArchive(): void {
  for (const name of [ARCHIVE, DIRECTORY, DATABASE, ISSUER]) removing("rm", "--force", "--volumes", name);
  removing("network", "rm", NETWORK);
}

/** The image of a product as the manifest names it, and its version. */
function tested(product: string): { readonly version: string; readonly image: string } {
  const [first] = manifest.compatibility.find((each) => each.product === product)?.tested ?? [];
  if (first === undefined) throw new Error(`the manifest names no image of ${product}`);
  return { version: first.version, image: `${first.image.repository}@${first.image.digest}` };
}

interface Container {
  readonly name: string;
  readonly image: string;
  readonly cpus: string;
  readonly memory: string;
  /** The name the other containers find it by. */
  readonly alias?: string;
  readonly port?: number;
  readonly variables?: Readonly<Record<string, string>>;
}

function run({ name, image, cpus, memory, alias, port, variables = {} }: Container): void {
  docker([
    ...["run", "--detach", "--name", name, "--cpus", cpus, "--memory", memory, "--network", NETWORK],
    ...(alias === undefined ? [] : ["--network-alias", alias]),
    ...(port === undefined ? [] : ["--publish", `127.0.0.1::${port}`]),
    ...Object.entries(variables).flatMap(([variable, value]) => ["--env", `${variable}=${value}`]),
    image,
  ]);
}

const portOf = (name: string, inside: number): number =>
  Number(/:(\d+)\s/.exec(docker(["port", name, `${inside}/tcp`]))?.[1]);

/** The `Authorization` header of this check's own requests. */
async function authorizationOf({ user, password, client }: Archive): Promise<string | undefined> {
  if (client === undefined) return user === undefined ? undefined : `Basic ${btoa(`${user}:${password}`)}`;
  const answer = await fetch(client.tokenUrl, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${client.id}:${client.secret}`)}` },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
  });
  const { access_token: token } = (await answer.json()) as { access_token?: string };
  if (token === undefined) throw new Error(`no token was issued: ${answer.status}`);
  return `Bearer ${token}`;
}

export interface Asked {
  readonly method?: string;
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly type?: string;
}

/** Asks the archive itself for `path`, which stands behind its base path or, with `atRoot`, behind its port. */
export async function ask(
  archive: Archive,
  path: string,
  { method, body, type }: Asked = {},
  atRoot = false,
): Promise<Response> {
  const authorization = await authorizationOf(archive);
  return fetch(`http://127.0.0.1:${archive.port}${atRoot ? "" : archive.basePath}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      accept: atRoot ? "application/json" : "application/dicom+json",
      ...(authorization === undefined ? {} : { authorization }),
      ...(type === undefined ? {} : { "content-type": type }),
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(120_000),
  });
}

async function until(what: string, isSo: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not so.
    if (await isSo().catch(() => false)) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(500);
  }
  throw new Error(`${what} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

function startOrthanc(mode: Mode): Archive {
  const { version, image } = tested("Orthanc");
  const isCapped = mode === "orthanc-capped";
  const [user, password] = ["tester", randomBytes(12).toString("hex")];
  run({
    ...{ name: ARCHIVE, image, cpus: "1", memory: "512m", port: 8042 },
    variables: {
      DICOM_WEB_PLUGIN_ENABLED: "true",
      // A second after the last file of a series it writes what it makes of it, which is no work of this check.
      ORTHANC__STABLE_AGE: "1",
      ORTHANC__REGISTERED_USERS: JSON.stringify({ [user]: password }),
      ...(isCapped ? { ORTHANC__LIMIT_FIND_RESULTS: String(CAP), ORTHANC__LIMIT_FIND_INSTANCES: String(CAP) } : {}),
    },
  });
  const at = { port: portOf(ARCHIVE, 8042), basePath: "/dicom-web" };
  return { mode, name: `orthanc-${version}`, ...at, user, password, ...(isCapped ? { cap: CAP } : {}) };
}

const SECURED = "dcm4che/dcm4chee-arc-psql:5.36.0-secure";
const BASE_PATH = "/dcm4chee-arc/aets/DCM4CHEE/rs";

function startDcm4chee(mode: Mode): Archive {
  const { version, image } = tested("dcm4chee-arc");
  const isSecured = mode === "dcm4chee-secured";
  const secret = randomBytes(12).toString("hex");
  run({
    ...{ name: DIRECTORY, alias: "ldap", image: "dcm4che/slapd-dcm4chee:2.6.15-36.0", cpus: "0.1", memory: "128m" },
  });
  const database = { POSTGRES_DB: "pacsdb", POSTGRES_USER: "pacs", POSTGRES_PASSWORD: "pacs" };
  run({
    ...{ name: DATABASE, alias: "db", image: "dcm4che/postgres-dcm4chee:18.6-36", cpus: "0.4", memory: "512m" },
    variables: database,
  });
  if (isSecured) {
    run({
      ...{
        name: ISSUER,
        alias: "keycloak",
        image: "dcm4che/keycloak:26.8.4",
        cpus: "0.5",
        memory: "1100m",
        port: 8880,
      },
      variables: {
        KC_HTTP_ENABLED: "true",
        KC_HTTP_PORT: "8880",
        KC_HOSTNAME: "http://keycloak:8880",
        KC_HOSTNAME_BACKCHANNEL_DYNAMIC: "false",
        KC_BOOTSTRAP_ADMIN_USERNAME: "admin",
        KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex"),
        RS_CLIENT_SECRET: secret,
        KEYCLOAK_WAIT_FOR: "ldap:389",
        KC_DB: "dev-file",
      },
    });
  }
  run({
    ...{ name: ARCHIVE, image: isSecured ? SECURED : image, cpus: "1.2", memory: "1800m", port: 8080 },
    variables: {
      ...database,
      WILDFLY_WAIT_FOR: `ldap:389 db:5432${isSecured ? " keycloak:8880" : ""}`,
      JAVA_OPTS: "-Xms256m -Xmx1000m -XX:MaxMetaspaceSize=400m -Djava.net.preferIPv4Stack=true",
      ...(isSecured ? { AUTH_SERVER_URL: "http://keycloak:8880", RS_CLIENT_SECRET: secret } : {}),
    },
  });
  const at = { port: portOf(ARCHIVE, 8080), basePath: BASE_PATH };
  const client = () => ({
    tokenUrl: `http://127.0.0.1:${portOf(ISSUER, 8880)}/realms/dcm4che/protocol/openid-connect/token`,
    id: "dcm4chee-arc-rs",
    secret,
  });
  return { mode, name: `dcm4chee-arc-${version}`, ...at, ...(isSecured ? { client: client() } : {}) };
}

const DIRECTORY_SIGN_IN = ["-x", "-D", "cn=admin,dc=dcm4che,dc=org", "-w", "secret"];

/** Gives dcm4chee-arc a cap on the rows of one answer, which it holds in its directory. */
async function capDcm4chee(archive: Archive): Promise<Archive> {
  const search = ["-LLL", "-o", "ldif-wrap=no", "-b", "dc=dcm4che,dc=org", "(objectClass=dcmArchiveDevice)", "dn"];
  const found = docker(["exec", DIRECTORY, "ldapsearch", ...DIRECTORY_SIGN_IN, ...search]);
  const device = /^dn: (.+)$/m.exec(found)?.[1];
  const change = ["changetype: modify", "replace: dcmQidoMaxNumberOfResults", `dcmQidoMaxNumberOfResults: ${CAP}`];
  docker(["exec", "-i", DIRECTORY, "ldapmodify", ...DIRECTORY_SIGN_IN], [`dn: ${device}`, ...change, ""].join("\n"));
  const { ok, status } = await ask(archive, "/dcm4chee-arc/ctrl/reload", { method: "POST" }, true);
  if (!ok) throw new Error(`the archive did not read its settings again: ${status}`);
  return { ...archive, cap: CAP };
}

export async function startArchive(mode: Mode): Promise<Archive> {
  stopArchive();
  docker(["network", "create", NETWORK]);
  const archive = mode.startsWith("orthanc") ? startOrthanc(mode) : startDcm4chee(mode);
  await until("the archive", async () => (await ask(archive, "/studies?limit=1")).ok);
  return mode === "dcm4chee-capped" ? capDcm4chee(archive) : archive;
}

const sql = (query: string): string =>
  docker(["exec", "-i", DATABASE, "psql", "-U", "pacs", "-d", "pacsdb", "-At"], query);

/** The witnesses once an archive has nothing left to write of its own. */
export async function settledWitnesses(archive: Archive): Promise<Readonly<Record<string, string>>> {
  // An archive may write down what it counts of a study or a series the first time that is asked for.
  for (const level of ["studies", "series"]) {
    for (let [at, rows] = [0, 1]; rows > 0; at += rows) {
      // oxlint-disable-next-line no-await-in-loop -- each part begins behind the one before it.
      const text = await (await ask(archive, `/${level}?limit=200&offset=${at}`)).text();
      rows = (JSON.parse(text || "[]") as unknown[]).length;
    }
  }
  let found = await witnessesOf(archive);
  await until("what the archive holds", async () => {
    await pause(5_000);
    const before = found;
    found = await witnessesOf(archive);
    return JSON.stringify(found) === JSON.stringify(before);
  });
  return found;
}

/** What the archive holds, in parts by name: a store, a change or a removal of anything in it changes one. */
export async function witnessesOf(archive: Archive): Promise<Readonly<Record<string, string>>> {
  if (archive.mode.startsWith("orthanc")) {
    const parts = ["/statistics", "/changes?last", "/studies", "/instances"].map(
      async (path) => [path, await (await ask(archive, path, {}, true)).text()] as const,
    );
    return Object.fromEntries(await Promise.all(parts));
  }
  const tables = sql("select tablename from pg_tables where schemaname = 'public' order by 1").split("\n");
  const lines = sql(
    tables
      .filter((table) => table !== "")
      .map(
        (table) =>
          `select '${table}', count(*), md5(coalesce(string_agg(x::text, '|' order by x::text), '')) from ${table} x;`,
      )
      .join("\n"),
  );
  const parts = lines.split("\n").filter((line) => line.includes("|"));
  return Object.fromEntries(parts.map((line) => [line.slice(0, line.indexOf("|")), line]));
}
