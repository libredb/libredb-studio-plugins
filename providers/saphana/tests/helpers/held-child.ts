/**
 * What tests/unit/held-memory.test.ts runs in a process of its own, under a memory limit: one call of the record against
 * the server whose port it is handed. It prints what the call came to and the most memory the process had.
 */
import { refusalOf, opened, type Opened, rowsOf } from "./served";

const CALLS: Readonly<Record<string, (on: Opened) => Promise<unknown>>> = {
  containers: (on) => on.tree({ action: "containers" }),
  list: (on) => on.tree({ action: "list", container: ["S"], kind: "table" }),
  execute: (on) => on.execute("CALL P()"),
  rows: async (on) => {
    const { results } = await on.execute("SELECT A FROM T", { page: { unlimited: true } });
    const [source] = results;
    let rows = 0;
    let longest = 0;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
      const batch = await source?.next({ maxRows: 5_000, maxBytes: 4 * 1_048_576, measure: () => 1 });
      rows += batch?.rows.length ?? 0;
      for (const [cell] of batch?.rows ?? []) longest = Math.max(longest, String(cell).length);
      if (batch?.done !== false) break;
    }
    await source?.close();
    return Promise.reject(new Error(`${rows} rows, the longest value ${longest}`));
  },
};

const [port, name] = process.argv.slice(2);
if (port !== undefined && name !== undefined) {
  const on = await opened(Number(port));
  const { message } = await refusalOf((CALLS[name] as (on: Opened) => Promise<unknown>)(on));
  await on.close();
  console.log(JSON.stringify({ message, peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
}
