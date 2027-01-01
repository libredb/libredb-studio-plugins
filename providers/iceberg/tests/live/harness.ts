/**
 * The package's built bundle as the live checks use it: opened and called as Studio does, under Bun and under Node.js,
 * through a proxy that writes down every request and lets none pass that is not in the closed table. Each check is told
 * in one line, never with a secret.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import type { Loose } from "./admin";

/** The program's one argument is a JSON file (iceberg-live.ts writes it) with the bundle's path and the servers. */
export const readInput = <T>(): T & { readonly bundle: string } =>
  JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as T & { readonly bundle: string };

const { default: record } = (await import(pathToFileURL(readInput<object>().bundle).href)) as { default: Loose };
export const { impl } = record;

export const runtime =
  process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for secrets in. */
export const seen: string[] = [];
export const unhandled: unknown[] = [];
process.on("unhandledRejection", (error) => unhandled.push(error));
let failed = 0;
let passed = 0;

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MINUTE = 60_000;
export const context = (signal: AbortSignal = AbortSignal.timeout(MINUTE)) => ({
  deadline: Date.now() + MINUTE,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const EDITOR = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export async function open(port: number, connection: object): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "iceberg",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...connection },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
  });
  return handle;
}

/** Keeps what `work` answers, and answers it. */
async function kept<T>(work: Promise<T>): Promise<T> {
  const answer = await work;
  seen.push(JSON.stringify(answer));
  return answer;
}

export const close = (handle: Loose) => impl.close(handle, context());
export const tree = (handle: Loose, request: object): Promise<Loose> =>
  kept(impl.objects.tree(handle, request, context()));
export const sourceOf = (handle: Loose, path: readonly string[], kind: string): Promise<Loose> =>
  kept(impl.objects.source(handle, { path, kind }, context()));
export const health = (handle: Loose): Promise<Loose> => kept(impl.health(handle, context()));
export const cautions = (handle: Loose): Promise<Loose> => kept(impl.testConnection.check(handle, context()));

export interface RunOptions {
  readonly page?: object;
  readonly runId?: string;
  readonly signal?: AbortSignal;
}

/** Runs `statement` and reads its page, or the whole result without one. */
export async function run(
  handle: Loose,
  statement: string,
  { page = { unlimited: true }, runId, signal }: RunOptions = {},
): Promise<{ rows: Record<string, Loose>[]; notices: string[] }> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context(signal));
  const [result] = answer.results;
  const rows: Record<string, Loose>[] = [];
  let ended: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
      const batch = await result.next({ maxRows: 1_000, maxBytes: 4_194_304, measure: () => 1 });
      for (const row of batch.rows) {
        rows.push(Object.fromEntries(result.columns.map(({ name }: Loose, at: number) => [name, row[at]])));
      }
      ({ done } = batch);
    }
  } finally {
    ended = await result.close();
  }
  const notices = [...answer.warnings, ...(ended?.warnings ?? [])].map(({ message }: Loose) => message);
  seen.push(JSON.stringify([rows, notices]));
  return { rows, notices };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    (answer) => `answered ${JSON.stringify(answer)}`,
    (error: Error) => {
      seen.push(JSON.stringify({ ...error, message: error.message }));
      return error.message;
    },
  );

export function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 600)}, got ${left?.slice(0, 600)}`);
}

export async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const told = await work();
    passed += 1;
    const more = typeof told === "string" ? `: ${told}` : "";
    console.log(`ok      ${name} (${Math.round(performance.now() - started)} ms)${more}`);
  } catch (error) {
    failed += 1;
    console.log(`FAILED  ${name}: ${(error as Error).message}`);
  }
}

export function finish(): never {
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

/** The seven requests of the closed table, and the one for a token. */
const PART = "(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+";
const PAGE = "pageToken=[^&]*&pageSize=\\d+";
const ALLOWED = [
  "GET /v1/config(?:\\?warehouse=[^&]+)?",
  `GET /v1/(?:.+/)?namespaces\\?(?:parent=[^&]+&)?${PAGE}`,
  `GET /v1/(?:.+/)?namespaces/${PART}`,
  `GET /v1/(?:.+/)?namespaces/${PART}/(?:tables|views)\\?${PAGE}`,
  `GET /v1/(?:.+/)?namespaces/${PART}/tables/${PART}\\?snapshots=(?:all|refs)`,
  `GET /v1/(?:.+/)?namespaces/${PART}/views/${PART}`,
  "POST /v1/oauth/tokens",
  // The wrong path prefix of a check.
  "GET /none/such/v1/config(?:\\?warehouse=[^&]+)?",
  "POST /none/such/v1/oauth/tokens",
].map((each) => new RegExp(`^${each}$`));

export interface Proxy {
  readonly port: number;
  /** The requests that came, without what stands before `/v1`. */
  readonly asked: string[];
  /** Those of them that are not in the closed table. None of them was passed on. */
  readonly strays: string[];
  /** Every key the catalog sent and every token it was sent. */
  readonly secrets: Set<string>;
  /** How long each answer waits. */
  delayMs: number;
  /** The requests that were given up by who asked. */
  givenUp: number;
  close(): void;
}

const KEY_NAME = /secret|token|access-key|session|password|credential|sas/i;
/** Every text of `value` that stands under the name of a key. */
function keysIn(value: unknown, found: Set<string>, name = ""): void {
  if (typeof value === "string" && KEY_NAME.test(name) && value.length >= 12) found.add(value);
  else if (Array.isArray(value)) for (const each of value) keysIn(each, found, name);
  else if (typeof value === "object" && value !== null) {
    for (const [own, each] of Object.entries(value)) keysIn(each, found, own);
  }
}

/** A proxy in front of the catalog at `port`, whose addresses begin with `base`. */
export async function proxied(port: number, base: string): Promise<Proxy> {
  const server = createServer((incoming, outgoing) => {
    const { method = "", url = "", headers } = incoming;
    const target = `${method} ${url.startsWith(base) ? url.slice(base.length) : url}`;
    proxy.asked.push(target);
    const { authorization = "" } = headers;
    if (authorization.startsWith("Bearer ")) proxy.secrets.add(authorization.slice("Bearer ".length));
    if (!ALLOWED.some((each) => each.test(target))) {
      proxy.strays.push(target);
      outgoing.writeHead(500).end();
      return;
    }
    const passed = request({ host: "127.0.0.1", port, method, path: url, headers }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("end", () => {
        const body = Buffer.concat(chunks);
        try {
          const told: Loose = JSON.parse(body.toString("utf8"));
          keysIn({ ...told, "next-page-token": undefined }, proxy.secrets);
        } catch {
          // An answer that is no JSON holds no key by its name.
        }
        setTimeout(() => {
          outgoing.writeHead(answer.statusCode ?? 500, { "content-type": answer.headers["content-type"] ?? "" });
          outgoing.end(body);
        }, proxy.delayMs);
      });
    });
    passed.on("error", () => outgoing.destroy());
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) proxy.givenUp += 1;
    });
    incoming.pipe(passed);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxy: Proxy = {
    port: (server.address() as AddressInfo).port,
    asked: [],
    strays: [],
    secrets: new Set(),
    delayMs: 0,
    givenUp: 0,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
  return proxy;
}

export interface TokenServer {
  readonly port: number;
  asked: number;
  /** What it answers a right secret with. */
  give: () => { readonly token: string; readonly seconds: number };
  close(): void;
}

/** A sign-in server beside the catalog, which knows one client. */
export async function tokenServer(client: Loose, give: TokenServer["give"]): Promise<TokenServer> {
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    tokens.asked += 1;
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const isKnown = form.get("client_id") === client.id && form.get("client_secret") === client.secret;
    const { token, seconds } = tokens.give();
    const answer = isKnown
      ? { access_token: token, token_type: "Bearer", expires_in: seconds }
      : { error: "invalid_client", error_description: "Invalid client" };
    outgoing.writeHead(isKnown ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tokens: TokenServer = {
    port: (server.address() as AddressInfo).port,
    asked: 0,
    give,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
  return tokens;
}
