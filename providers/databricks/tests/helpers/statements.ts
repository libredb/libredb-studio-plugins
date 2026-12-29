/** A session on the scripted server, and a statement run on it to its rows. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DatabricksError } from "../../src/errors";
import { runStatement, type StatementSession } from "../../src/execute";
import { Runs } from "../../src/runs";
import { PRINCIPAL_FIELDS, TOKEN_FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";
import { type DatabricksOptions, type FakeColumn, type FakeDatabricks, fakeDatabricks } from "./fake-databricks";

export interface StatementsOptions extends DatabricksOptions {
  readonly readOnly?: boolean;
  readonly principal?: boolean;
  readonly statementTimeoutMs?: number;
  readonly fields?: Readonly<Record<string, string>>;
}

export interface RunOptions {
  readonly runId?: string;
  readonly page?: PageBound;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface Statements {
  readonly server: FakeDatabricks;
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
  const { readOnly = false, principal = false, statementTimeoutMs, fields = {} } = options;
  const server = await fakeDatabricks(options);
  const read = readConnectionOptions({ connection: { ...(principal ? PRINCIPAL_FIELDS : TOKEN_FIELDS), ...fields } });
  const client = createClient({
    options: { ...read, origin: { scheme: "http", host: "127.0.0.1", port: server.port }, tls: null },
    readOnly,
    egress: passThroughEgress(),
  });
  const session: StatementSession = {
    client,
    runs: new Runs(),
    readOnly,
    isPrincipal: principal,
    warehouseId: read.warehouseId,
    catalog: read.catalog,
    schema: read.schema,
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
      client.close();
      await server.close();
    },
  };
}

/** The package's failure `work` ends with. */
export async function refusal(work: Promise<unknown>): Promise<DatabricksError> {
  const error = await work.then(
    (answer) => new Error(`answered ${JSON.stringify(answer)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DatabricksError)) throw error;
  return error;
}

export const NUMBERS: readonly FakeColumn[] = [{ name: "n", type_name: "INT" }];
/** `count` rows of one number each, from `from` on. */
export const numbers = (count: number, from = 1): readonly (readonly [string])[] =>
  Array.from({ length: count }, (_, at) => [String(from + at)] as const);
