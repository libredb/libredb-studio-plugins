/**
 * The calls of the live checks on a loaded provider, as Studio's host makes them. It imports nothing but Node's own
 * modules, so Node.js runs it as it is.
 */
import { lookup } from "node:dns";

// oxlint-disable-next-line typescript/no-explicit-any -- the package is read as JavaScript, as Studio reads it.
export type Loose = any;

export const runtime =
  process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;

export const context = (ms = 60_000) => ({
  deadline: Date.now() + ms,
  signal: AbortSignal.timeout(ms),
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});

export function open(impl: Loose, connection: object, { refuseWrites = false, ...rest }: Loose = {}): Promise<Loose> {
  return impl.open({
    ...context(),
    engine: "databricks",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
}

export interface RunOptions {
  /** The rows of the page, or null for all. */
  readonly limit?: number | null;
  readonly runId?: string;
  readonly signal?: AbortSignal;
  /** The time of the call, in milliseconds. */
  readonly ms?: number;
}

/** Runs a statement and answers its columns, its rows and its warnings. */
export async function run(impl: Loose, handle: Loose, statement: string, options: RunOptions = {}): Promise<Loose> {
  const { limit = 501, runId, signal, ms = 120_000 } = options;
  const page = limit === null ? { unlimited: true } : { limit, offset: 0 };
  const request = { statement, page, ...(runId === undefined ? {} : { runId }) };
  const ctx = () => ({ ...context(ms), ...(signal === undefined ? {} : { signal }) });
  const answer = await impl.console.execute(handle, request, ctx());
  const [source] = answer.results;
  const rows: unknown[][] = [];
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
      const batch = await source.next({ maxRows: 10_000, maxBytes: 64_000_000, measure: () => 1 });
      for (const row of batch.rows) rows.push(row);
      ({ done } = batch);
    }
  } finally {
    await source.close();
  }
  return { columns: source.columns, rows, warnings: answer.warnings.map(({ message }: Loose) => message) };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

/** The signals a script is ended with: from a terminal, from the script that started it, or by a terminal that closes. */
export const ENDS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Has a signal run `stop` before it ends this process: a statement nobody stops goes on, and is billed. */
export function stopsOnSignal(stop: () => Promise<unknown>): void {
  let ending = false;
  for (const signal of ENDS) {
    process.on(signal, () => {
      if (ending) return;
      ending = true;
      void stop()
        .then(
          () => console.log(`ended by ${signal}: what ran was told to stop`),
          (error: Error) => console.log(`ended by ${signal}, and the stop failed: ${error.message}`),
        )
        .finally(() => process.exit(1));
    });
  }
}

/** Checks that count what held and print one line each. */
export function checks() {
  const counted = { passed: 0, failed: 0 };
  return {
    counted,
    async check(what: string, work: () => Promise<unknown>, expected: unknown): Promise<void> {
      let got: unknown;
      try {
        got = await work();
      } catch (error) {
        got = `threw ${(error as Error).message}`;
      }
      const holds = JSON.stringify(got) === JSON.stringify(expected);
      counted[holds ? "passed" : "failed"] += 1;
      console.log(`${holds ? "ok  " : "FAIL"} ${what}${holds ? "" : `: got ${JSON.stringify(got)}`}`);
    },
  };
}
