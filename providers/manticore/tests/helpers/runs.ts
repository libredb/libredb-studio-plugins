/** One run of the editor against a double: a session over a client, and what a run answered or was refused with. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { ManticoreError } from "../../src/errors";
import { type RunSession, runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";
import { SIGN_IN } from "./credentials";
import { passThroughEgress } from "./egress";

export function sessionOf(port: number, more: Partial<RunSession> = {}): RunSession & { readonly client: Client } {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port, ...SIGN_IN } as never });
  return {
    client: createClient(options, passThroughEgress()),
    runs: createRuns(),
    readOnly: false,
    secretForms: options.secretForms,
    statementTimeoutMs: undefined,
    ...more,
  };
}

export interface RunOptions {
  readonly page?: PageBound;
  readonly runId?: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface Ran {
  readonly rows: readonly (readonly (readonly unknown[])[])[];
  readonly counts: readonly (number | undefined)[];
  readonly columns: readonly (readonly string[])[];
  readonly warnings: readonly string[];
  readonly pageApplied: boolean;
  readonly boundApplied: boolean;
}

export async function run(session: RunSession, statement: string, options: RunOptions = {}): Promise<Ran> {
  const {
    page = { limit: 51, offset: 0 },
    runId,
    signal = new AbortController().signal,
    deadlineMs = 20_000,
  } = options;
  const context = { signal, deadline: Date.now() + deadlineMs } as Parameters<typeof runStatement>[2];
  const answer: Omit<ExecuteAnswer, "executionTimeMs"> = await runStatement(
    session,
    { statement, page, ...(runId === undefined ? {} : { runId }) },
    context,
  );
  const limit = { maxRows: 2_000_000, maxBytes: 2 ** 31, measure: () => 1 };
  const batches = await Promise.all(answer.results.map((result) => result.next(limit)));
  return {
    rows: batches.map(({ rows }) => rows),
    counts: answer.results.map(({ rowCount }) => rowCount),
    columns: answer.results.map(({ columns }) => columns.map(({ name, type }) => `${name}:${type}`)),
    warnings: answer.warnings.map(({ message }) => message),
    pageApplied: answer.pageApplied,
    boundApplied: answer.boundApplied === true,
  };
}

/** What a run was refused with. */
export async function refusal(work: Promise<unknown>): Promise<ManticoreError> {
  return work.then(
    (answer) => {
      throw new Error(`nothing was refused: ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error as ManticoreError,
  );
}
