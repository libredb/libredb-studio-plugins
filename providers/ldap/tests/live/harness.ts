/**
 * The package's built bundle as the live checks use it: opened and called as Studio does, under Bun and under Node.js,
 * with each check told in one line, never with a secret.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";
import type { Stack } from "./stack";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
export type Loose = any;

/** The program's one argument is a JSON file (ldap-live.ts writes it) with the bundle's path and the server. */
export const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Stack & { readonly bundle: string };

const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

export const runtime =
  process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for secrets in. */
export const seen: string[] = [];
export const unhandled: unknown[] = [];
process.on("unhandledRejection", (error) => unhandled.push(error));
let failed = 0;
let passed = 0;

const keep = <T>(answer: T): T => {
  seen.push(JSON.stringify(answer) ?? "");
  return answer;
};

const context = (signal: AbortSignal = AbortSignal.timeout(120_000)) => ({
  deadline: Date.now() + 120_000,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const POLICY = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export interface Page {
  readonly rows: readonly Record<string, Loose>[];
  readonly columns: readonly string[];
  readonly notices: readonly string[];
  readonly rowCount: number | undefined;
}

export interface Session {
  run(statement: string, page?: object, runId?: string): Promise<Page>;
  cancel(runId: string): Promise<Loose>;
  /** One page of a level. */
  scan(pattern?: string, cursor?: string, count?: number): Promise<Loose>;
  source(key: string, kind?: string): Promise<Loose>;
  tree(request: object): Promise<Loose>;
  overview(): Promise<Loose>;
  health(): Promise<Loose>;
  check(): Promise<readonly string[]>;
  close(): Promise<void>;
}

const host = "127.0.0.1";

export async function open(port: number, connection: object, tls?: object): Promise<Session> {
  const { handle } = await impl.open({
    ...context(),
    engine: "ldap",
    connectionId: "live",
    connection: { host, port, ...connection },
    ...(tls === undefined ? {} : { tls }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: POLICY,
  });
  return {
    async run(statement, page = { unlimited: true }, runId = undefined) {
      const answer = await impl.console.execute(handle, { statement, page, runId }, context());
      const [result] = answer.results;
      const columns: string[] = result.columns.map(({ name }: Loose) => name);
      const rows: Record<string, Loose>[] = [];
      const most = "limit" in page ? Number(page.limit) : Number.POSITIVE_INFINITY;
      let ended: Loose;
      try {
        for (let done = false; !done && rows.length < most;) {
          const limit = { maxRows: Math.min(1_000, most - rows.length), maxBytes: 4_194_304, measure: () => 1_000 };
          // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
          const batch = await result.next(limit);
          columns.push(...(batch.newColumns ?? []).map(({ name }: Loose) => name));
          for (const row of batch.rows) {
            const cells = columns.map((name, at) => [name, row[at]] as const);
            rows.push(Object.fromEntries(cells.filter(([, cell]) => cell !== undefined && cell !== null)));
          }
          ({ done } = batch);
        }
      } finally {
        ended = await result.close();
      }
      const notices = [...answer.warnings, ...(ended?.warnings ?? [])].map(({ message }: Loose) => message);
      return keep({ rows, columns, notices, rowCount: ended?.rowCount });
    },
    cancel: (runId) => impl.console.cancel(handle, { runId }, context()),
    scan: async (pattern, cursor = "0", count = 1_000) =>
      keep(
        await impl.objects.keyScan(
          handle,
          { cursor, count, level: true, ...(pattern === undefined ? {} : { pattern }) },
          context(),
        ),
      ),
    source: async (key, kind = "entry") => keep(await impl.objects.source(handle, { path: [key], kind }, context())),
    tree: async (request) => keep(await impl.objects.tree(handle, request, context())),
    overview: async () => keep(await impl.monitoring.panel(handle, { panel: "overview" }, context())).overview,
    health: async () => keep(await impl.health(handle, context())),
    check: async () =>
      keep(await impl.testConnection.check(handle, context())).cautions.map(({ id }: { id: string }) => id),
    close: () => impl.close(handle, context()),
  };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    ({ message }: Error) => {
      seen.push(message);
      return message;
    },
  );

/** Opens, and closes again; answers what the open was refused with. */
export const opening = (port: number, connection: object, tls?: object): Promise<string> =>
  refusal(open(port, connection, tls).then((session) => session.close()));

export function equal(actual: unknown, expected: unknown, where = ""): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`${where} expected ${right?.slice(0, 900)}, got ${left?.slice(0, 900)}`);
}

export function holds(condition: boolean, otherwise: string): void {
  if (!condition) throw new Error(otherwise);
}

/** What the process holds, in MiB. */
export const held = (): number => Math.round(process.memoryUsage.rss() / 1_048_576);

export async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const told = await work();
    passed += 1;
    const more = typeof told === "string" ? `: ${told}` : "";
    console.log(`ok      ${name} (${Math.round(performance.now() - started)} ms, ${held()} MiB)${more}`);
  } catch (error) {
    failed += 1;
    console.log(`FAILED  ${name}: ${(error as Error).message}`);
  }
}

export function finish(): never {
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

export interface Relay {
  readonly port: number;
  /** The connections that were made, and those that are open. */
  readonly dialled: number;
  readonly open: number;
  /** Ends every connection on both sides. */
  cut(): void;
  close(): void;
}

/** A relay from `address` to `port` of this machine that holds every byte for `ms` each way. */
export async function relay(port: number, ms = 0, address = host): Promise<Relay> {
  const sockets = new Set<Socket>();
  let dialled = 0;
  let isOpen = 0;
  const later = (work: () => void): void => void (ms === 0 ? work() : setTimeout(work, ms));
  const server = createServer((from) => {
    dialled += 1;
    isOpen += 1;
    from.once("close", () => {
      isOpen -= 1;
    });
    from.setNoDelay(true);
    const to = connect({ host, port, noDelay: true });
    for (const [one, other] of [
      [from, to],
      [to, from],
    ] as const) {
      sockets.add(one);
      one.on("data", (bytes) => later(() => other.write(bytes)));
      one.on("close", () => {
        sockets.delete(one);
        later(() => other.destroy());
      });
      one.on("error", () => undefined);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, address, resolve));
  return {
    port: (server.address() as { port: number }).port,
    get dialled() {
      return dialled;
    },
    get open() {
      return isOpen;
    },
    cut: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () => server.close(),
  };
}
