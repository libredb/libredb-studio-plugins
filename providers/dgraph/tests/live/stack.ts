/**
 * The live check's servers: each tested version as it comes, and the later one also with access control lists, with a
 * security token, and over TLS. They start one after the other, each with its Zero in a container of this check's own
 * name, with ports that Docker chooses on this machine alone. `stopServer` removes it, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { makeTlsMaterial } from "../helpers/tls-material";

const [EARLIER = "", LATER = ""] = (manifest.compatibility[0]?.tested ?? []).map(({ version }) => version);
/** Access control is open to everybody from the later version on alone. */
export const MODES = [EARLIER, LATER, `${LATER}-acl`, `${LATER}-token`, `${LATER}-tls`] as const;
export type Mode = string;

export interface Server {
  readonly mode: Mode;
  readonly version: string;
  readonly port: number;
  /** The port of its Zero, and the one it speaks gRPC at: neither answers a query over HTTP. */
  readonly zeroPort: number;
  readonly grpcPort: number;
  /** The security token the server asks for. */
  readonly token?: string;
  /** The password of `groot`, where the server has access control lists. */
  readonly password?: string;
  /** The authority of its certificate, as PEM. */
  readonly ca?: string;
}

/** Another name lets two runs share one machine. */
const NAME = process.env.LIBREDB_LIVE_DGRAPH_CONTAINER ?? "libredb-dgraph-live";
const START_TIMEOUT_MS = 120_000;
/** How long a token of a user lasts here, so that it runs out while the check looks. */
export const TOKEN_SECONDS = 15;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", NAME], { stdio: "ignore" });
  } catch {
    // It was not there.
  }
}

export interface Asked {
  readonly body?: string;
  readonly type?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Asks the server itself for `path`, or its Zero with `atZero`. */
export async function ask(server: Server, path: string, asked: Asked = {}, atZero = false): Promise<unknown> {
  const { body, type = "application/json", headers = {} } = asked;
  const port = atZero ? server.zeroPort : server.port;
  const isSecure = server.ca !== undefined && !atZero;
  const answer = await fetch(`http${isSecure ? "s" : ""}://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(server.token === undefined ? {} : { "x-dgraph-authtoken": server.token }),
      ...(body === undefined ? {} : { "content-type": type }),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
    ...(isSecure ? { tls: { ca: server.ca } } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await answer.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Asks as `ask` does, and throws what the server says went wrong. */
export async function asked(...args: Parameters<typeof ask>): Promise<Readonly<Record<string, never>>> {
  const answer = (await ask(...args)) as { readonly errors?: unknown };
  if (typeof answer !== "object" || answer.errors !== undefined) throw new Error(JSON.stringify(answer).slice(0, 500));
  return answer as Readonly<Record<string, never>>;
}

/** Signs in as `user`, for the headers of a request of the check's own. */
export async function signedIn(
  server: Server,
  user = "groot",
  password = server.password,
): Promise<Record<string, string>> {
  if (server.password === undefined) return {};
  const query = "mutation($u: String, $p: String) { login(userId: $u, password: $p) { response { accessJWT } } }";
  const body = JSON.stringify({ query, variables: { u: user, p: password } });
  const { data } = (await asked(server, "/admin", { body })) as unknown as {
    data: { login: { response: { accessJWT: string } } };
  };
  return { "x-dgraph-accesstoken": data.login.response.accessJWT };
}

/** The flags of the server by its mode, and the files they name. */
function flagsOf(mode: Mode): {
  readonly flags: string;
  readonly files: Readonly<Record<string, string>>;
  readonly more: Partial<Server>;
} {
  const open = `--security "whitelist=0.0.0.0/0"`;
  if (mode.endsWith("-acl")) {
    const flags = `${open} --acl "secret-file=/live/acl; access-ttl=${TOKEN_SECONDS}s"`;
    return { flags, files: { acl: randomBytes(16).toString("hex") }, more: { password: "password" } };
  }
  if (mode.endsWith("-token")) {
    const token = randomBytes(12).toString("hex");
    return { flags: `--security "whitelist=0.0.0.0/0; token=${token}; anonymous=none"`, files: {}, more: { token } };
  }
  if (mode.endsWith("-tls")) {
    const { ca, server } = makeTlsMaterial();
    const flags = `${open} --tls "ca-cert=/live/ca; server-cert=/live/cert; server-key=/live/key; use-system-ca=false"`;
    return { flags, files: { ca, cert: server.cert, key: server.key }, more: { ca } };
  }
  return { flags: open, files: {}, more: {} };
}

export async function startServer(mode: Mode): Promise<Server> {
  stopServer();
  const version = mode.split("-")[0] as string;
  const image = manifest.compatibility[0]?.tested.find((each) => each.version === version)?.image;
  if (image === undefined) throw new Error(`the manifest names no image of ${version}`);
  const { flags, files, more } = flagsOf(mode);
  const written = Object.entries(files).map(
    ([name, text]) => `echo ${Buffer.from(text).toString("base64")} | base64 -d > /live/${name}`,
  );
  const start = [
    "mkdir -p /live",
    ...written,
    "(dgraph zero > /live/zero.log 2>&1 &)",
    `exec dgraph alpha ${flags} > /live/alpha.log 2>&1`,
  ];
  const ports = [8080, 6080, 9080].flatMap((port) => ["--publish", `127.0.0.1::${port}`]);
  docker(
    ...["run", "--detach", "--name", NAME, "--cpus", "2", "--memory", "3g", "--env", "GOMEMLIMIT=2000MiB", ...ports],
    ...[`${image.repository}@${image.digest}`, "bash", "-c", start.join("\n")],
  );
  const portOf = (inside: number): number => Number(/:(\d+)\s/.exec(docker("port", NAME, `${inside}/tcp`))?.[1]);
  const server: Server = { mode, version, port: portOf(8080), zeroPort: portOf(6080), grpcPort: portOf(9080), ...more };
  const end = Date.now() + START_TIMEOUT_MS;
  const isReady = async (): Promise<boolean> => {
    const headers = await signedIn(server);
    await asked(server, "/query", { body: '{"query":"schema(pred: dgraph.type) { type }"}', headers });
    return JSON.stringify(await ask(server, "/health")).includes('"healthy"');
  };
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not so.
    if (await isReady().catch(() => false)) return server;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(500);
  }
  throw new Error(
    `the server was not ready in ${START_TIMEOUT_MS / 1_000} seconds: ${docker("exec", NAME, "tail", "-n", "5", "/live/alpha.log")}`,
  );
}
