/**
 * The live check's servers: HAPI FHIR as a server of each of three versions of the standard, Blaze, and Medplum with
 * its PostgreSQL and Redis, one after the other, in containers of this check's own name with ports that Docker chooses
 * on this machine alone. They resolve no name of the outside. `stopServer` removes them, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export const MODES = ["hapi-4.0.1", "hapi-4.3.0", "hapi-5.0.0", "blaze", "medplum"] as const;
export type Mode = (typeof MODES)[number];

export interface Server {
  readonly mode: Mode;
  /** The product and its version, as the fixtures are named. */
  readonly name: string;
  readonly port: number;
  readonly basePath: string;
  /** The `Authorization` header of this check's own requests, where the server asks for one. */
  readonly authorization?: string;
  /** The clients a connection signs in with, by what they may read: made for this run. */
  readonly clients?: Readonly<Record<"all" | "narrow", Client>>;
}

export interface Client {
  readonly id: string;
  readonly secret: string;
}

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_FHIR_CONTAINER ?? "libredb-fhir-live";
const NETWORK = `${CONTAINER}-network`;
const [POSTGRES, REDIS] = [`${CONTAINER}-postgres`, `${CONTAINER}-redis`];
const START_TIMEOUT_MS = 240_000;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs docker for what may not be there, which a first start and a second stop find so. */
function removing(...args: string[]): void {
  try {
    execFileSync("docker", args, { stdio: "ignore" });
  } catch {
    // It was not there.
  }
}

export function stopServer(): void {
  for (const name of [CONTAINER, POSTGRES, REDIS]) removing("rm", "--force", "--volumes", name);
  removing("network", "rm", NETWORK);
}

/** The image of a product as the manifest names it, and its version. */
function tested(product: string): { readonly version: string; readonly image: string } {
  const [first] = manifest.compatibility.find((each) => each.product === product)?.tested ?? [];
  if (first === undefined) throw new Error(`the manifest names no image of ${product}`);
  return { version: first.version, image: `${first.image.repository}@${first.image.digest}` };
}

const variables = (values: Readonly<Record<string, string>>): string[] =>
  Object.entries(values).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

interface Container {
  readonly name: string;
  readonly image: string;
  readonly cpus: string;
  readonly memory: string;
  readonly options?: readonly string[];
  readonly command?: readonly string[];
}

function run({ name, image, cpus, memory, options = [], command = [] }: Container): void {
  docker(
    ...["run", "--detach", "--name", name, "--cpus", cpus, "--memory", memory, "--dns", "127.0.0.1"],
    ...[...options, image, ...command],
  );
}

const portOf = (inside: number): number => Number(/:(\d+)\s/.exec(docker("port", CONTAINER, `${inside}/tcp`))?.[1]);

export interface Asked {
  readonly method?: string;
  readonly body?: unknown;
  readonly type?: string;
  readonly prefer?: string;
  /** The `Authorization` header in the place of this check's own; empty for none. */
  readonly authorization?: string;
}

/** Asks the server itself for `path`, which stands behind its base path or, with `atRoot`, behind its port. */
export function ask(
  { port, basePath, authorization: own = "" }: Omit<Server, "mode" | "name">,
  path: string,
  { method, body, type = "application/fhir+json", prefer, authorization = own }: Asked = {},
  atRoot = false,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${atRoot ? "" : basePath}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      accept: "application/fhir+json",
      ...(authorization === "" ? {} : { authorization }),
      ...(prefer === undefined ? {} : { prefer }),
      ...(body === undefined ? {} : { "content-type": type }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000),
  });
}

/** The JSON of a request that has to succeed. */
// oxlint-disable-next-line typescript/no-explicit-any -- the caller knows what it asked for.
export async function must(answer: Promise<Response>): Promise<any> {
  const response = await answer;
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text || "null");
}

async function ready(server: Omit<Server, "mode" | "name">): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const isReady = await ask(server, "/metadata").then(
      ({ ok }) => ok,
      () => false,
    );
    if (isReady) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(500);
  }
  throw new Error(`the server was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

const MEDPLUM_PORT = 8103;

/** Starts Medplum beside a PostgreSQL and a Redis of its own. */
async function startMedplum(image: string): Promise<void> {
  const password = randomBytes(12).toString("hex");
  const own = ["--network", NETWORK];
  docker("network", "create", NETWORK);
  run({
    ...{ name: POSTGRES, image: "postgres:17-alpine", cpus: "0.5", memory: "700m" },
    options: [
      ...[...own, "--tmpfs", "/var/lib/postgresql/data"],
      ...variables({ POSTGRES_USER: "medplum", POSTGRES_PASSWORD: password, POSTGRES_DB: "medplum" }),
    ],
    command: ["postgres", "-c", "shared_buffers=128MB"],
  });
  run({
    ...{ name: REDIS, image: "redis:7-alpine", cpus: "0.2", memory: "100m" },
    options: own,
    command: ["redis-server", "--requirepass", password],
  });
  // The server of PostgreSQL's first start ends before the one that stays, so it is asked over the network.
  const isUp = () => {
    try {
      docker("exec", POSTGRES, "pg_isready", "-q", "-h", POSTGRES, "-U", "medplum");
      return true;
    } catch {
      return false;
    }
  };
  // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
  for (let times = 0; times < 120 && !isUp(); times += 1) await pause(500);
  run({
    ...{ name: CONTAINER, image, cpus: "1.3", memory: "2000m" },
    options: [
      ...[...own, "--publish", `127.0.0.1::${MEDPLUM_PORT}`],
      ...variables({
        MEDPLUM_PORT: String(MEDPLUM_PORT),
        // An address no connection can reach, as one behind a gateway states it.
        MEDPLUM_BASE_URL: "http://medplum.test/",
        MEDPLUM_APP_BASE_URL: "http://app.medplum.test/",
        MEDPLUM_STORAGE_BASE_URL: "http://medplum.test/storage/",
        MEDPLUM_DATABASE_HOST: POSTGRES,
        MEDPLUM_DATABASE_PORT: "5432",
        MEDPLUM_DATABASE_DBNAME: "medplum",
        MEDPLUM_DATABASE_USERNAME: "medplum",
        MEDPLUM_DATABASE_PASSWORD: password,
        MEDPLUM_REDIS_HOST: REDIS,
        MEDPLUM_REDIS_PORT: "6379",
        MEDPLUM_REDIS_PASSWORD: password,
        MEDPLUM_BINARY_STORAGE: "file:/tmp/binary/",
        MEDPLUM_SUPPORT_EMAIL: '"Test" <test@example.test>',
        MEDPLUM_ALLOWED_ORIGINS: "*",
        MEDPLUM_BOT_LAMBDA_ROLE_ARN: "",
        MEDPLUM_BOT_LAMBDA_LAYER_NAME: "",
        // The records of this check are more than a minute's share of a new project.
        MEDPLUM_DEFAULT_FHIR_QUOTA: "10000000",
      }),
    ],
    command: ["env"],
  });
}

/** Makes a project with two clients on a new Medplum, one that reads all of it and one that reads observations alone. */
async function medplumClients(server: Omit<Server, "mode" | "name">): Promise<Server["clients"]> {
  const post = (path: string, body: object, token?: string) =>
    must(
      ask(
        server,
        path,
        {
          body,
          type: "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        true,
      ),
    );
  const verifier = randomBytes(32).toString("hex");
  // The user every new server starts with, as its documentation states it.
  const login = await post("/auth/login", {
    email: "admin@example.com",
    password: "medplum_admin",
    scope: "openid",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    codeChallengeMethod: "S256",
    remember: false,
  });
  const { code } =
    login.code === undefined
      ? await post("/auth/profile", { login: login.login, profile: login.memberships[0].id })
      : login;
  const form = new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier });
  const signedIn = await must(
    ask(server, "/oauth2/token", { body: form.toString(), type: "application/x-www-form-urlencoded" }, true),
  );
  const token: string = signedIn.access_token;
  const authorization = `Bearer ${token}`;
  const made = await must(
    ask(server, "/Project/$init", {
      body: { resourceType: "Parameters", parameter: [{ name: "name", valueString: "Trial" }] },
      authorization,
    }),
  );
  const project: string = made.resourceType === "Project" ? made.id : made.parameter[0].resource.id;
  const { entry } = await must(ask(server, `/ClientApplication?_project=${project}`, { authorization }));
  const policy = await must(
    ask(server, "/AccessPolicy", {
      body: {
        resourceType: "AccessPolicy",
        name: "observations",
        meta: { project },
        resource: [{ resourceType: "Observation", readonly: true }],
      },
      authorization,
    }),
  );
  const narrow = await post(
    `/admin/projects/${project}/client`,
    { name: "narrow", accessPolicy: { reference: `AccessPolicy/${policy.id}` } },
    token,
  );
  const [{ resource: all }] = entry;
  return { all: { id: all.id, secret: all.secret }, narrow: { id: narrow.id, secret: narrow.secret } };
}

const basic = ({ id, secret }: Client): string => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

export async function startServer(mode: Mode): Promise<Server> {
  stopServer();
  if (mode === "medplum") {
    const { version, image } = tested("Medplum");
    await startMedplum(image);
    const at = { port: portOf(MEDPLUM_PORT), basePath: "/fhir/R4" };
    await ready(at);
    const clients = await medplumClients(at);
    return { mode, name: `medplum-${version}`, ...at, authorization: basic((clients as { all: Client }).all), clients };
  }
  const { version, image } = tested(mode === "blaze" ? "Blaze" : "HAPI FHIR");
  const [, fhir = ""] = mode.split("-");
  const release: Readonly<Record<string, string>> = { "4.3.0": "R4B", "5.0.0": "R5" };
  run({
    ...{ name: CONTAINER, image, cpus: "2", memory: mode === "blaze" ? "1700m" : "1300m" },
    options: [
      ...["--publish", "127.0.0.1::8080"],
      ...variables({
        JAVA_TOOL_OPTIONS: "-Xmx800m",
        ...(release[fhir] === undefined ? {} : { "hapi.fhir.fhir_version": release[fhir] }),
      }),
    ],
  });
  const at = { port: portOf(8080), basePath: "/fhir" };
  await ready(at);
  return { mode, name: mode === "blaze" ? `blaze-${version}` : `hapi-fhir-${version}-r${fhir}`, ...at };
}
