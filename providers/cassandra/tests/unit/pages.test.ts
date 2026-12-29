/** What waits of a result (src/pages.ts), over a statement's answers written here. */
import { expect, test } from "bun:test";
import { StatementPages } from "../../src/pages";
import type { CassandraSentRows } from "../../src/transport";

test("a result that was closed holds its page no more", async () => {
  const closed: StatementPages[] = [];
  const pagesRows: WeakRef<object>[] = [];
  const closeOne = async () => {
    const rows: CassandraSentRows = { left: 2, textPlaces: new Set(), read: () => [] };
    pagesRows.push(new WeakRef(rows));
    let sent: CassandraSentRows | undefined = rows;
    const pages = new StatementPages(
      async () => {
        const answer = { fieldNames: ["n"], columnTypes: { n: "int" }, rows: [], sent: sent! };
        sent = undefined;
        return { ...answer, pageState: null, bytes: 1_000_000, unread: null };
      },
      {
        onlyReads: true,
        groups: false,
        maxRows: undefined,
        signal: new AbortController().signal,
        failure: (error) => error as Error,
      },
    );
    await pages.load();
    pages.stop();
    closed.push(pages);
  };
  // oxlint-disable-next-line no-await-in-loop -- one after the other.
  for (let at = 0; at < 60; at += 1) await closeOne();
  await Bun.sleep(0);
  Bun.gc(true);
  expect(pagesRows.filter((rows) => rows.deref() !== undefined).length).toBeLessThan(6);
  expect(closed.every((pages) => pages.count === 2)).toBe(true);
});

test("a statement that is sent once is not sent again where its result is closed in the turn of a read", async () => {
  let sends = 0;
  const pages = new StatementPages(
    async () => {
      sends += 1;
      const sent: CassandraSentRows = { left: 2, textPlaces: new Set(), read: () => [[1]] };
      return { fieldNames: ["n"], columnTypes: { n: "int" }, rows: [], sent, pageState: null, bytes: 1, unread: null };
    },
    {
      onlyReads: false,
      groups: false,
      maxRows: undefined,
      signal: new AbortController().signal,
      failure: (error) => error as Error,
    },
  );
  await pages.load();
  pages.stop();

  await expect(pages.read()).rejects.toThrow("The result was closed while its rows were being read.");
  expect(sends).toBe(1);
});
