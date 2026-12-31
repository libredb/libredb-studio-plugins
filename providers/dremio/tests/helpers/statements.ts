/** A session on the scripted server, and a statement run on it to its rows. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DremioError } from "../../src/errors";
import { runStatement, type StatementSession } from "../../src/execute";
import { Runs } from "../../src/runs";
import { type Times, TIMES } from "../../src/wait";
import { PASSWORD_FIELDS, TOKEN_FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";
import { column, type DremioOptions, type FakeColumn, type FakeDremio, fakeDremio, type Json } from "./fake-dremio";

export interface StatementsOptions extends DremioOptions {
  readonly readOnly?: boolean;
  /** Whether the connection carries a typed token in place of a user and a password. */
  readonly token?: boolean;
  readonly context?: string;
  readonly statementTimeoutMs?: number;
  /** The waits a test makes shorter than the package's own. */
  readonly times?: Partial<Times>;
}

export interface RunOptions {
  readonly runId?: string;
  readonly page?: PageBound;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface Statements {
  readonly server: FakeDremio;
  readonly session: StatementSession;
  start(statement: string, options?: RunOptions): Promise<Omit<ExecuteAnswer, "executionTimeMs">>;
  run(
    statement: string,
    options?: RunOptions,
  ): Promise<{
    readonly rows: readonly (readonly unknown[])[];
    readonly rowCount: number | undefined;
    readonly columns: readonly unknown[];
    readonly warnings: readonly string[];
  }>;
  close(): Promise<void>;
}

export const LIMIT = { maxRows: 10_000, maxBytes: 64 * 1_048_576, measure: () => 1 };

export async function statements(options: StatementsOptions = {}): Promise<Statements> {
  const { readOnly = false, token = true, context, statementTimeoutMs } = options;
  const times = { ...TIMES, ...options.times };
  const server = await fakeDremio(options);
  const read = readConnectionOptions({
    connection: { ...(token ? TOKEN_FIELDS : PASSWORD_FIELDS), port: server.port, database: context ?? "" },
  });
  const client = createClient({ options: read, egress: passThroughEgress(), times });
  const session: StatementSession = {
    client,
    runs: new Runs(times),
    readOnly,
    version: "26.0.5",
    context: read.context,
    statementTimeoutMs,
  };
  const start: Statements["start"] = async (statement, { runId, page, signal, deadlineMs } = {}) =>
    runStatement({
      session,
      statement,
      page: page ?? { limit: 501, offset: 0 },
      runId,
      ctx: { signal: signal ?? new AbortController().signal, deadline: Date.now() + (deadlineMs ?? 60_000) },
    });
  return {
    server,
    session,
    start,
    async run(statement, run) {
      const { results, warnings } = await start(statement, run);
      const [source] = results;
      if (source === undefined) throw new Error("the run answered no result");
      const rows: (readonly unknown[])[] = [];
      try {
        for (let done = false; !done;) {
          // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
          const batch = await source.next(LIMIT);
          for (const row of batch.rows) rows.push(row);
          ({ done } = batch);
        }
      } finally {
        await source.close();
      }
      return {
        rows,
        rowCount: source.rowCount,
        columns: source.columns,
        warnings: warnings.map(({ message }) => message),
      };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/** The package's failure `work` ends with. */
export async function refusal(work: Promise<unknown>): Promise<DremioError> {
  const error = await work.then(
    (answer) => new Error(`answered ${JSON.stringify(answer)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DremioError)) throw error;
  return error;
}

export const NUMBERS: readonly FakeColumn[] = [column("n", "INTEGER")];
/** `count` rows of one number each, from `from` on. */
export const numbers = (count: number, from = 1): readonly Json[] =>
  Array.from({ length: count }, (_, at) => ({ n: from + at }));
/** The answer of a write that says how many rows it changed. */
export const counted = (name: string, count: number) => ({
  columns: [column(name, "BIGINT")],
  rows: [{ [name]: count }],
});
/** The answer of a statement that says whether it was done. */
export const said = (ok: boolean, summary = "a summary") => ({
  columns: [column("ok", "BOOLEAN"), column("summary", "VARCHAR")],
  rows: [{ ok, summary }],
  rowCount: 0,
});
