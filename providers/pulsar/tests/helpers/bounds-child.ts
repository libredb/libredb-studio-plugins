/**
 * What tests/unit/bounds.test.ts runs in a process of its own: one read of a server whose answers are as large as they
 * may be, or larger. It prints what the read came to and by how much the process grew at its most, and ends itself
 * where it grows past what every case may take.
 */
import { lookup } from "node:dns";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { runStatement } from "../../src/execute";
import { createTopics, listObjects } from "../../src/objects";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";

const MIB = 1_048_576;
const MOST_MIB = 700;
const [name = "", port = ""] = process.argv.slice(2);

const watch = setInterval(() => {
  if (process.memoryUsage.rss() < MOST_MIB * MIB) return;
  console.error("grew past its limit");
  process.kill(process.pid, "SIGKILL");
}, 5);

const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: Number(port) } });
const client = createClient(options, { lookup: () => lookup as never });
const reader = client.reader(new AbortController().signal, () => 20_000);

/** The rows of a run, let go of one batch after another, and how it ended. */
async function run(limit?: number): Promise<string> {
  const { results } = await runStatement({
    reader,
    search: client.search,
    readOnly: false,
    positions: createPositions(),
    run: createRuns().start(undefined),
    statement: JSON.stringify({ messages: { topic: "acme/shop/large", ...(limit === undefined ? {} : { limit }) } }),
    page: { unlimited: true },
  });
  const [result] = results;
  let rows = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
    const batch = await result?.next({ maxRows: 1_000, maxBytes: 4 * MIB, measure: () => 1_000 });
    rows += batch?.rows.length ?? 0;
    done = batch?.done ?? true;
  }
  const end = await result?.close();
  return `${rows} rows, ${end !== undefined && end.boundApplied === true ? "ended early" : "whole"}`;
}

const cases: Readonly<Record<string, () => Promise<string>>> = {
  bodies: () => run(),
  batch: () => run(50),
  list: async () => `${(await listObjects(createTopics(), reader, ["acme", "shop"], "topic")).length} topics`,
  endless: async () => String(await reader.read({ name: "clusters" })),
};

const before = process.memoryUsage.rss();
const outcome = await (cases[name] as () => Promise<string>)().catch((error: Error) => error.message);
const grew = Math.round((process.resourceUsage().maxRSS * 1_024 - before) / MIB);
console.log(JSON.stringify({ outcome, grew }));
client.close();
clearInterval(watch);
