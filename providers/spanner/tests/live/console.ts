/**
 * What both files of checks share: the built bundle opened as Studio opens it, a statement run and read, and one line
 * for each check. It imports nothing of the package but its built bundle.
 */
import { lookup } from "node:dns";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
export type Loose = any;
export type Engine = "spanner" | "spannerpg";

const lines = createInterface({ input: process.stdin });
const gone = new AbortController();
lines.once("close", () => gone.abort());
/** Fires when the script that started these checks is not there any more: it keeps their input open while it is. */
export const scriptGone = gone.signal;
/**
 * What the script hands its checks, as the first line of their input, so that a key is in no file: the bundle's path,
 * the connection's fields and the database of each dialect.
 */
export const input = JSON.parse((await once(lines, "line"))[0] as string) as Loose;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
export const { impl } = record;
export const runtime =
  process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;

export const context = (ms = 60_000, signal: AbortSignal = AbortSignal.timeout(ms)) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});

export async function open(engine: Engine, fields: object = {}, readOnly = false, ms = 60_000): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(ms),
    engine,
    connectionId: "live",
    connection: { ...input.connection, database: input.databases[engine], ...fields },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  });
  return handle;
}

export interface Ran {
  readonly rows: unknown[][];
  readonly types: string[];
  readonly rowCount: number | undefined;
  readonly warnings: string[];
}

/** Runs a statement and reads its whole result; integers no number holds are written with an n. */
export async function run(handle: Loose, statement: string, more: Loose = {}): Promise<Ran> {
  const { page = { unlimited: true }, runId, ms = 60_000, signal } = more;
  const request = { statement, page, ...(runId === undefined ? {} : { runId }) };
  const answer = await impl.console.execute(handle, request, context(ms, signal));
  const [source] = answer.results;
  const rows: unknown[][] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
    const batch = await source.next({ maxRows: 1_000, maxBytes: 8_000_000, measure: () => 1 });
    for (const row of batch.rows) rows.push(row.map((cell: unknown) => (typeof cell === "bigint" ? `${cell}n` : cell)));
    ({ done } = batch);
  }
  const end = await source.close();
  return {
    rows,
    types: source.columns.map(({ type }: Loose) => type),
    rowCount: source.rowCount ?? end?.rowCount,
    warnings: (answer.warnings ?? []).map(({ message }: Loose) => message),
  };
}

export const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

export const pause = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms));
const numbers = (count: number): string => `ARRAY[${Array.from({ length: count }, (_, at) => at).join(", ")}]`;
/** A subquery of one number that takes a while: it goes over `thousands` times a thousand pairs. */
export function slowCount(engine: Engine, thousands: number): string {
  if (engine === "spanner") {
    return `(SELECT COUNT(*) FROM UNNEST(GENERATE_ARRAY(1,1000)) a, UNNEST(GENERATE_ARRAY(1,${thousands})) b WHERE MOD(a*b,7)=99)`;
  }
  return `(SELECT COUNT(*) FROM unnest(${numbers(1_000)}) a, unnest(${numbers(thousands)}) b WHERE MOD(a*b,7)=99)`;
}
