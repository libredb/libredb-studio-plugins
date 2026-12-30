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

export function open(impl: Loose, connection: object): Promise<Loose> {
  return impl.open({ ...context(), engine: "salesforce", connectionId: "live", connection, policy: {} });
}

export interface RunOptions {
  /** The rows of the page, or null for all. */
  readonly limit?: number | null;
  readonly offset?: number;
  readonly runId?: string;
  readonly signal?: AbortSignal;
  /** The time of the call, in milliseconds. */
  readonly ms?: number;
}

/** Runs a statement and answers its columns, its rows and its warnings. */
export async function run(impl: Loose, handle: Loose, statement: string, options: RunOptions = {}): Promise<Loose> {
  const { limit = 501, offset = 0, runId, signal, ms = 120_000 } = options;
  const page = limit === null ? { unlimited: true } : { limit, offset };
  const request = { statement, page, ...(runId === undefined ? {} : { runId }) };
  const ctx = () => ({ ...context(ms), ...(signal === undefined ? {} : { signal }) });
  const answer = await impl.console.execute(handle, request, ctx());
  const [source] = answer.results;
  const columns = source.columns.map(({ name }: Loose) => name);
  const rows: unknown[][] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
      const batch = await source.next({ maxRows: 10_000, maxBytes: 64_000_000, measure: () => 1 });
      columns.push(...(batch.newColumns ?? []).map(({ name }: Loose) => name));
      for (const row of batch.rows) rows.push(row);
      ({ done } = batch);
    }
  } finally {
    end = await source.close();
  }
  return { columns, rows, warnings: (end?.warnings ?? []).map(({ message }: Loose) => message) };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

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
