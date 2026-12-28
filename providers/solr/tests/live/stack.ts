/**
 * The live check's servers: both tested versions of Solr, each as a SolrCloud and as a standalone server, in a
 * container of this check's own name with a port that Docker chooses on this machine alone. One runs at a time, and
 * `stopServer` removes it, also after a failed start. A standalone server asks everyone to sign in, and a SolrCloud only
 * for one of its collections, so a connection is tried with a user and without one.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export type Mode = "cloud" | "standalone";

export interface Server {
  readonly version: string;
  readonly mode: Mode;
  readonly port: number;
  /** The password of each user, made for this run. */
  readonly users: Readonly<Record<string, string>>;
}

const { tested } = manifest.compatibility[0]!;
export const VERSIONS: readonly string[] = tested.map(({ version }) => version);

/** The cores a standalone server starts with; a SolrCloud makes its collections as it is filled. */
const CORES = ["products", "types"] as const;

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_SOLR_CONTAINER ?? "libredb-solr-live";
const START_TIMEOUT_MS = 180_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

/** Asks `path` below /solr, signed in as `user` where one is named. */
export function ask(
  { port, users, mode }: Server,
  path: string,
  {
    body,
    user = mode === "cloud" ? undefined : "admin",
    password,
  }: { body?: unknown; user?: string; password?: string } = {},
): Promise<Response> {
  const secret = password ?? users[user ?? ""];
  return fetch(`http://127.0.0.1:${port}/solr${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(user === undefined ? {} : { authorization: `Basic ${btoa(`${user}:${secret}`)}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
}

/** `ask` for a request that has to succeed. */
export async function must(server: Server, path: string, body?: unknown): Promise<void> {
  const response = await ask(server, path, { body });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 500)}`);
}

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    if (await ready().catch(() => false)) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${what} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

/** A password as Solr's Basic sign-in stores one: the hash of its hash with a salt, and the salt. */
function stored(password: string): string {
  const salt = randomBytes(32);
  const once = createHash("sha256").update(salt).update(password).digest();
  return `${createHash("sha256").update(once).digest("base64")} ${salt.toString("base64")}`;
}

/**
 * A standalone server knows an administrator, a reader, a writer who may list nothing and a user who may do nothing. A
 * SolrCloud closes one collection to all but the administrator, by a rule a standalone server does not apply.
 */
function security(mode: Mode, users: Server["users"]): string {
  const may = (name: string, ...role: string[]) => ({ name, role: ["admin", ...role] });
  const permissions =
    mode === "cloud"
      ? [{ ...may("closed"), collection: "private", path: "/*" }]
      : [
          may("read", "reader", "writer"),
          may("schema-read", "reader", "writer"),
          may("core-admin-read", "reader"),
          may("update", "writer"),
          may("all"),
        ];
  return JSON.stringify({
    authentication: {
      class: "solr.BasicAuthPlugin",
      blockUnknown: mode === "standalone",
      credentials: Object.fromEntries(Object.entries(users).map(([user, password]) => [user, stored(password)])),
    },
    authorization: {
      class: "solr.RuleBasedAuthorizationPlugin",
      "user-role": Object.fromEntries(Object.keys(users).map((user) => [user, user])),
      permissions,
    },
  });
}

/** Closes the collection `private` of a SolrCloud, whose rules stand in its ZooKeeper. */
export async function closePrivate(server: Server): Promise<void> {
  const copy =
    'printf %s "$SECURITY" > /tmp/security.json && solr zk cp /tmp/security.json zk:/security.json -z localhost:9983';
  docker("exec", CONTAINER, "bash", "-c", copy);
  await until("the closed collection", async () => (await ask(server, "/private/schema/uniquekey")).status === 401);
}

const CONFIGSET = "/opt/solr/server/solr/configsets/_default";

/** What the container runs: version 10 starts as a SolrCloud unless it is told not to, and version 9 the other way. */
function command(version: string, mode: Mode): readonly string[] {
  const ten = version.startsWith("10.");
  if (mode === "cloud") return ten ? ["solr-foreground"] : ["solr-foreground", "-c"];
  const start = ten ? "solr-foreground --user-managed" : "solr-foreground";
  const cores = CORES.map((core) => `precreate-core ${core} ${CONFIGSET} && `).join("");
  return ["bash", "-c", `${cores}printf %s "$SECURITY" > /var/solr/data/security.json && exec ${start}`];
}

export async function startServer(version: string, mode: Mode): Promise<Server> {
  stopServer();
  const image = tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of Solr ${version}`);
  const users = Object.fromEntries(
    ["admin", "reader", "writer", "nobody"].map((user) => [user, randomBytes(12).toString("hex")]),
  );
  const environment = ["--env", "SOLR_HEAP=1g", "--env", `SECURITY=${security(mode, users)}`];
  const run = ["run", "--detach", "--name", CONTAINER, "--cpus", "2", "--memory", "3g", "-p", "127.0.0.1::8983"];
  docker(...run, ...environment, `${image.repository}@${image.digest}`, ...command(version, mode));
  const port = Number(/:(\d+)\s/.exec(docker("port", CONTAINER, "8983/tcp"))?.[1]);
  const server = { version, mode, port, users };
  await until(`Solr ${version}`, async () => (await ask(server, "/admin/info/system")).ok);
  // A core answers 503 for as long as it is loaded.
  for (const core of mode === "cloud" ? [] : CORES) {
    // oxlint-disable-next-line no-await-in-loop -- one core after the other.
    await until(core, async () => (await ask(server, `/${core}/schema/uniquekey`)).ok);
  }
  return server;
}
