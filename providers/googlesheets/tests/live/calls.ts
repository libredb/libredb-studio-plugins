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
  return impl.open({
    ...context(),
    engine: "googlesheets",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  });
}

export interface RunOptions {
  /** The rows of the page, or null for all. */
  readonly limit?: number | null;
  readonly offset?: number;
  readonly runId?: string;
}

/** Runs a request and answers its columns, its rows and its warnings. */
export async function run(impl: Loose, handle: Loose, request: object, options: RunOptions = {}): Promise<Loose> {
  const { limit = 501, offset = 0, runId } = options;
  const page = limit === null ? { unlimited: true } : { limit, offset };
  const answer = await impl.console.execute(
    handle,
    { statement: JSON.stringify(request), page, ...(runId === undefined ? {} : { runId }) },
    context(120_000),
  );
  const [source] = answer.results;
  const rows: unknown[][] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
      const batch = await source.next({ maxRows: 10_000, maxBytes: 64_000_000, measure: () => 1 });
      for (const row of batch.rows) rows.push(row);
      ({ done } = batch);
    }
  } finally {
    end = await source.close();
  }
  // What a run learned on the way comes with its end.
  const warnings = [...answer.warnings, ...(end?.warnings ?? [])];
  return { columns: source.columns, rows, warnings: warnings.map(({ message }: Loose) => message) };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

/** Checks that count what held and print one line each; `quiet` keeps what differs to its form. */
export function checks(quiet = false) {
  const counted = { passed: 0, failed: 0 };
  const shown = (value: unknown): string => (quiet ? form(value) : JSON.stringify(value));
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
      console.log(`${holds ? "ok  " : "FAIL"} ${what}${holds ? "" : `: got ${shown(got)}`}`);
    },
  };
}

/** The words of a value that are its form alone: keys, types and lengths, and no text or number of the spreadsheet. */
export function form(value: unknown, depth = 0): string {
  if (typeof value === "string") return `text of ${value.length}`;
  if (value === null || typeof value !== "object") return value === null ? "null" : typeof value;
  if (depth === 6) return "...";
  if (Array.isArray(value)) {
    return `[${value.length}: ${[...new Set(value.slice(0, 20).map((each) => form(each, depth + 1)))].join(" or ")}]`;
  }
  return `{${Object.entries(value)
    .slice(0, 30)
    .map(([key, each]) => `${key}: ${form(each, depth + 1)}`)
    .join(", ")}}`;
}
