/** A session over a fake endpoint, and its runs read as Studio reads them. */
import { type Page, pumpPage } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { type RunSession, runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";
import { passThroughEgress } from "./egress";
import type { FakeEndpoint } from "./fake-endpoint";

export function sessionOf(
  endpoint: Pick<FakeEndpoint, "port">,
  more: Partial<RunSession> & { readonly apiPath?: string } = {},
): RunSession {
  const { apiPath = "/ds/query", ...rest } = more;
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: endpoint.port, apiPath } as never });
  return {
    client: createClient(options, passThroughEgress()),
    runs: createRuns(),
    readOnly: false,
    secretForms: [],
    statementTimeoutMs: undefined,
    ...rest,
  };
}

export const callOf = (deadlineMs = 20_000, signal = new AbortController().signal) =>
  ({ deadline: Date.now() + deadlineMs, signal, env: { get: () => undefined } }) as never;

export interface PageOptions {
  readonly offset?: number;
  /** All rows where it is left out. */
  readonly limit?: number;
  readonly maxBytes?: number;
}

/** One page of a statement, pulled as Studio pulls it. */
export async function pageOf(
  session: RunSession,
  statement: string,
  { offset = 0, limit, maxBytes = 1_048_576 * 64 }: PageOptions = {},
): Promise<Page & { readonly warnings: readonly string[]; readonly columns: readonly string[] }> {
  const ctx = callOf();
  const bound = limit === undefined ? { unlimited: true as const } : { offset, limit };
  const { results, warnings } = await runStatement(session, { statement, page: bound as never }, ctx);
  const [result] = results;
  if (result === undefined) throw new Error("expected one result");
  const batchMaxBytes = Math.min(maxBytes, 1_048_576);
  const page = await pumpPage(result, { maxRows: Math.max(1, limit ?? 10_000_000), maxBytes, batchMaxBytes }, ctx);
  return {
    ...page,
    warnings: (warnings ?? []).map(({ message }) => message),
    columns: result.columns.map(({ name }) => name),
  };
}
