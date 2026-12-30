/** Answers read to their end, for the tests that look at all of one. */
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import type { SearchHttpTransport } from "../../src/http-transport";
import type { SearchColumns, SearchRow } from "../../src/transport";

/** One statement's answer at the transport: its columns, and its rows keyed by their names. */
export async function readWhole(
  transport: SearchHttpTransport,
  sql: string,
  signal: AbortSignal,
): Promise<SearchColumns & { readonly rows: readonly SearchRow[] }> {
  const answer = transport.start(sql, signal);
  const cells: (readonly unknown[])[] = [];
  // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
  while (!answer.ended) cells.push(...(await answer.read()));
  const { fieldNames, columnTypes } = answer;
  const names = fieldNames ?? [];
  const rows = cells.map((row) => Object.fromEntries(names.map((name, at) => [name, row[at]])));
  return { fieldNames, columnTypes, rows };
}

/** Every row of `result`, asked for as Studio does, and its count, which an answer read as it is asked for states at its close. */
export async function drained(
  result: ResultSource,
): Promise<{ readonly rows: readonly (readonly unknown[])[]; readonly rowCount: number | undefined }> {
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- each pull answers the rows after the one before.
    const batch = await result.next({ maxRows: 100_000, maxBytes: 32 * 1024 * 1024, measure: encodedRowBytes });
    for (const row of batch.rows) rows.push(row);
    ({ done } = batch);
  }
  const end = await result.close();
  return { rows, rowCount: result.rowCount ?? end?.rowCount };
}
