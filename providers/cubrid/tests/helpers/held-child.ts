/**
 * What tests/unit/held-memory.test.ts runs in a process of its own, under a memory limit: one call of the record against
 * the broker whose port it is handed. It prints what the call came to. Buffers lie outside the heap Node.js bounds, so
 * the process also looks at what it takes as a whole, and ends itself where that is too much.
 */
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { type Opened, opened, refusalOf, rowsOf } from "./served";

const MOST_BYTES = 700 * 1024 * 1024;

const CALLS: Readonly<Record<string, (on: Opened) => Promise<unknown>>> = {
  containers: async (on) => (await refusalOf(on.tree({ action: "containers" }))).message,
  refused: async (on) => (await refusalOf(on.rows("SELECT a FROM t"))).message,
  /** Reads a result without keeping it. */
  count: async (on) => {
    const [source] = (await on.execute("SELECT a FROM t", { page: { unlimited: true } })).results;
    for (let count = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
      const batch = await source?.next({ maxRows: 5_000, maxBytes: 4 * 1_048_576, measure: encodedRowBytes });
      count += batch?.rows.length ?? 0;
      if (batch?.done !== false) {
        // oxlint-disable-next-line no-await-in-loop -- the last turn.
        await source?.close();
        return count;
      }
    }
  },
  rows: async (on) => (await rowsOf((await on.execute("SELECT a FROM t")).results[0])).length,
};

const [port, name] = process.argv.slice(2);
if (port !== undefined && name !== undefined) {
  const watch = setInterval(() => {
    if (process.memoryUsage.rss() > MOST_BYTES) process.exit(9);
  }, 5);
  const on = await opened(Number(port));
  const said = await (CALLS[name] as (on: Opened) => Promise<unknown>)(on);
  await on.close();
  clearInterval(watch);
  console.log(JSON.stringify(said));
}
