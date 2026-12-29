/** A session's statements on a fake Athena over a real socket, below the served record. */
import type { ExecuteRequest, ResultSource, Warning } from "@libredb/provider-sdk/calls";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { AthenaError } from "../../src/errors";
import { runStatement, type StatementSession } from "../../src/execute";
import { Runs } from "../../src/runs";
import type { WorkgroupSettings } from "../../src/workgroup";
import { KEY_FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";
import { type AthenaOptions, type FakeAthena, fakeAthena, type FakeColumn } from "./fake-athena";

export const SETTINGS: WorkgroupSettings = {
  enforced: false,
  outputLocation: "s3://example-results/",
  managed: false,
  scanLimit: 1_000_000_000,
  engine: "Athena engine version 3",
};

export interface StatementsOptions extends AthenaOptions {
  readonly connection?: Readonly<Record<string, string>>;
  readonly settings?: WorkgroupSettings | undefined;
  readonly readOnly?: boolean;
  readonly statementTimeoutMs?: number;
}

export interface Told {
  readonly columns: ResultSource["columns"];
  readonly rowCount: number | undefined;
  readonly rows: readonly (readonly unknown[])[];
  readonly warnings: readonly Warning[];
}

export interface RunOptions extends Partial<ExecuteRequest> {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface Statements {
  readonly server: FakeAthena;
  readonly session: StatementSession;
  start(statement: string, options?: RunOptions): ReturnType<typeof runStatement>;
  /** Runs a statement and reads its result to the end. */
  run(statement: string, options?: RunOptions): Promise<Told>;
  close(): Promise<void>;
}

export async function statements(options: StatementsOptions = {}): Promise<Statements> {
  const { connection, readOnly = false, statementTimeoutMs, ...athena } = options;
  const server = await fakeAthena(athena);
  const fields = { host: "127.0.0.1", port: server.port, ...KEY_FIELDS, region: "eu-west-1", ...connection };
  const read = readConnectionOptions({ connection: fields });
  const client = createClient(read, passThroughEgress());
  const settings = "settings" in options ? options.settings : SETTINGS;
  const session: StatementSession = {
    client,
    runs: new Runs(),
    readOnly,
    workgroup: { name: read.workgroup, settings, stale: false },
    outputLocation: read.outputLocation,
    database: read.database,
    secretForms: read.secretForms,
    statementTimeoutMs,
  };
  const start: Statements["start"] = (statement, { signal, deadlineMs = 60_000, runId, page } = {}) =>
    runStatement({
      session,
      statement,
      page: page ?? { limit: 501, offset: 0 },
      runId,
      ctx: { signal: signal ?? new AbortController().signal, deadline: Date.now() + deadlineMs },
    });
  return {
    server,
    session,
    start,
    async run(statement, given) {
      const { results, warnings } = await start(statement, given);
      const [result] = results as [ResultSource];
      const rows = await rowsOf(result);
      return { columns: result.columns, rowCount: result.rowCount, rows, warnings };
    },
    async close() {
      client.close();
      await server.close();
    },
  };
}

/** Every row of `source`, which is closed after them. */
export async function rowsOf(source: ResultSource): Promise<readonly (readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
    const batch = await source.next({ maxRows: 10_000, maxBytes: 64 * 1_048_576, measure: encodedRowBytes });
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  await source.close();
  return rows;
}

export async function refusal(work: Promise<unknown>): Promise<AthenaError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof AthenaError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

export const NUMBERS: readonly FakeColumn[] = [{ Name: "n", Type: "integer" }];
export const numbers = (count: number): string[][] => Array.from({ length: count }, (_, at) => [String(at)]);
