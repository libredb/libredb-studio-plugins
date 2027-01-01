/** Reads a result the way Studio does: page by page through the SDK's own pump, each page a run of its own. */
import { BATCH_MAX_BYTES, type Page, PAGE_MAX_BYTES, pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";

const context = () => ({ signal: new AbortController().signal, deadline: Date.now() + 60_000 });

export const pageOf = (source: ResultSource, maxRows: number, maxBytes: number = PAGE_MAX_BYTES): Promise<Page> =>
  pumpPage(source, { maxRows, maxBytes, batchMaxBytes: BATCH_MAX_BYTES }, context());

export interface Shown {
  readonly names: readonly string[];
  /** Each row as the names of its cells and their values. */
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly page: Page;
}

/** The rows of one page by the names of their columns. */
export function shown(source: ResultSource, page: Page): Shown {
  const names = [...source.columns, ...(page.newColumns ?? [])].map(({ name }) => name);
  const rows = page.rows.map((row) =>
    Object.fromEntries(row.flatMap((value, at) => (value === undefined ? [] : [[names[at]!, value]]))),
  );
  return { names, rows, page };
}

/** Every page to the end, `sizes` giving how many rows each may have and `maxBytes` how many bytes. */
export async function everyPage(
  run: (limit: number, offset: number) => Promise<ResultSource>,
  sizes: () => number,
  maxBytes: () => number = () => PAGE_MAX_BYTES,
): Promise<readonly Shown[]> {
  const pages: Shown[] = [];
  for (let offset = 0; ;) {
    const limit = sizes();
    /* oxlint-disable no-await-in-loop -- a page is asked for once the one before it is shown. */
    const source = await run(limit, offset);
    const page = shown(source, await pageOf(source, limit, maxBytes()));
    /* oxlint-enable no-await-in-loop */
    pages.push(page);
    offset += page.rows.length;
    // A page that holds fewer rows than it may, and was not cut by its size, is the last one.
    if (page.page.end !== "byte-limit" && page.rows.length < limit) return pages;
    if (page.rows.length === 0) throw new Error("a page without a row goes on");
  }
}
