/**
 * A document as a row of a result, for an answer held whole (`provider.ts`) and for one still being read
 * (`reading.ts`). It imports nothing, so the package's entry loads no driver with it.
 */

/** One document as the grid shows it, by its own keys. */
export type DocumentRow = Record<string, unknown>;

/** The cells of `row` under `keys`, a key that its document lacks an absent one. */
export function documentCells(row: DocumentRow, keys: readonly string[]): unknown[] {
  return keys.map((key) => (Object.hasOwn(row, key) ? row[key] : undefined));
}
