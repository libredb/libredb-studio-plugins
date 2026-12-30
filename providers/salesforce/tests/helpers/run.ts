/** One run of a statement against the scripted server, read as Studio reads it: a pull at a time, then the close. */
import { encodedRowBytes, type PageBound, type ResultSource } from "@libredb/provider-sdk/calls";
import type { Client } from "../../src/client";
import { runStatement } from "../../src/execute";
import { createPositions, type Positions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { bounds, clientAt } from "./client";
import { type FakeSalesforce, fakeSalesforce, type SalesforceOptions } from "./fake-salesforce";

export interface ReadResult {
  readonly columns: readonly string[];
  /** The rows by the names of their columns, without the cells a row lacks. */
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly warnings: readonly string[];
  readonly rowCount: number | undefined;
}

const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));

/** Reads `source` to its end, or no further than `most` rows, and closes it. */
export async function readAll(
  source: ResultSource,
  { most = Number.POSITIVE_INFINITY, maxRows = 1_000 } = {},
): Promise<ReadResult> {
  const names = source.columns.map(({ name }) => name);
  const rows: Record<string, unknown>[] = [];
  try {
    for (let done = false; !done && rows.length < most;) {
      const batch = await source.next({
        maxRows: Math.min(maxRows, most - rows.length),
        maxBytes: 1_048_576,
        measure,
        readsNextRowBytes: true,
      });
      names.push(...(batch.newColumns ?? []).map(({ name }) => name));
      for (const row of batch.rows) {
        if (row.length !== names.length) throw new Error(`a row of ${row.length} cells under ${names.length} columns`);
        rows.push(Object.fromEntries(names.flatMap((name, at) => (row[at] === undefined ? [] : [[name, row[at]]]))));
      }
      ({ done } = batch);
    }
  } catch (error) {
    await source.close();
    throw error;
  }
  const end = await source.close();
  const warnings = (end?.warnings ?? []).map((warning) => (typeof warning === "string" ? warning : warning.message));
  return { columns: names, rows, warnings, rowCount: end?.rowCount ?? source.rowCount };
}

export interface Connected {
  readonly server: FakeSalesforce;
  readonly client: Client;
  readonly positions: Positions;
  /** What the run says with its first rows. */
  said(): readonly string[];
  source(statement: string, page?: PageBound, signal?: AbortSignal): Promise<ResultSource>;
  read(statement: string, page?: PageBound): Promise<ReadResult>;
  close(): Promise<void>;
}

export const WHOLE: PageBound = { unlimited: true };

export async function connect(options: SalesforceOptions = {}): Promise<Connected> {
  const server = await fakeSalesforce(options);
  const client = clientAt(server.port);
  const positions = createPositions();
  const runs = createRuns();
  let said: readonly string[] = [];
  const source = async (text: string, page: PageBound = WHOLE, signal?: AbortSignal) => {
    const run = runs.start(undefined);
    const stops = signal === undefined ? run.signal : AbortSignal.any([run.signal, signal]);
    const sendFor = (statement: string) => (request: Parameters<Client["send"]>[0]) =>
      client.send(request, bounds({ signal: stops, statement }));
    const { results, warnings } = await runStatement({
      sendFor,
      positions,
      run,
      statement: text,
      page,
      usage: client.usage,
    });
    said = warnings.map(({ message }) => message);
    return results[0] as ResultSource;
  };
  return {
    server,
    client,
    positions,
    source,
    said: () => said,
    read: async (text, page) => readAll(await source(text, page)),
    async close() {
      client.close();
      await server.close();
    },
  };
}

/** `count` records of an object, each with its number, as a query of `Id` and `Name` answers them. */
export function records(count: number, from = 0): readonly Record<string, unknown>[] {
  return Array.from({ length: count }, (_, at) => ({
    attributes: { type: "Account", url: `/services/data/v67.0/sobjects/Account/001${from + at}` },
    Id: `001${String(from + at).padStart(15, "0")}`,
    Name: `name ${from + at}`,
  }));
}
