/**
 * The package's built bundle as the live checks use it: opened and called as Studio does, under Bun and under Node.js,
 * with each check told in one line, never with a secret.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
export type Loose = any;

/** The program's one argument is a JSON file (harper-live.ts writes it) with the bundle's path and the servers. */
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
export const context = (signal: AbortSignal = AbortSignal.timeout(60_000)) => ({
  deadline: Date.now() + 60_000,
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

export async function open(
  port: number,
  connection: object = {},
  { policy = {}, ...rest }: Loose = {},
): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "harper",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...connection },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, ...policy },
    ...rest,
  });
  return handle;
}

/** `value` as a text to compare: bytes as their list, and a BigInt marked as one. */
export const asText = (value: unknown): string =>
  JSON.stringify(value, (_key, held: unknown) => {
    if (typeof held === "bigint") return `${held}n`;
    return held instanceof Uint8Array ? [...held] : held;
  }) ?? "undefined";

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
): Promise<{ rows: Record<string, Loose>[]; warnings: string[]; changed: number | undefined }> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context(signal));
  const [result] = answer.results;
  const rows: Record<string, Loose>[] = [];
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
      const batch = await result.next({ maxRows: 1_000, maxBytes: 4_194_304, measure: (row: Loose) => row.length });
      for (const row of batch.rows) {
        rows.push(Object.fromEntries(result.columns.map(({ name }: Loose, at: number) => [name, row[at]])));
      }
      ({ done } = batch);
    }
  } finally {
    await result.close();
  }
  seen.push(asText(rows.slice(0, 50)));
  return { rows, warnings: answer.warnings.map(({ message }: Loose) => message), changed: result.rowCount };
}

export const close = (handle: Loose) => impl.close(handle, context());
export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    ({ message }: Error) => {
      seen.push(message);
      return message;
    },
  );

export function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [asText(actual), asText(expected)];
  if (left !== right) throw new Error(`expected ${right.slice(0, 600)}, got ${left.slice(0, 600)}`);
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

export interface Relay {
  readonly port: number;
  /** The connections that were made. */
  readonly dialled: number;
  /** The bytes that came from the package. */
  readonly received: number;
  /** Ends every connection on both sides. */
  cut(): void;
  close(): void;
}

/** A relay to `port` of this machine that holds every byte for `ms` each way. */
export async function relay(port: number, ms: number): Promise<Relay> {
  const sockets = new Set<Socket>();
  let [dialled, received] = [0, 0];
  const server = createServer((from) => {
    dialled += 1;
    const to = connect({ host: "127.0.0.1", port, noDelay: true });
    from.on("data", ({ length }) => {
      received += length;
    });
    const pairs: readonly (readonly [Socket, Socket])[] = [
      [from, to],
      [to, from],
    ];
    for (const [one, other] of pairs) {
      sockets.add(one);
      one.on("data", (bytes) => setTimeout(() => other.write(bytes), ms));
      one.on("close", () => {
        sockets.delete(one);
        setTimeout(() => other.destroy(), ms);
      });
      one.on("error", () => undefined);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    get dialled() {
      return dialled;
    },
    get received() {
      return received;
    },
    cut: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () => server.close(),
  };
}
