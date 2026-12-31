/**
 * Reads rows of very many maps, or of very many byte arrays, over the real driver and a small Bolt server. The test that
 * starts this bundles it for Node.js and gives it little old space.
 *
 * Arguments: a map's key, or `bytes` for byte arrays of 16 bytes in the place of the maps, how many of them are in a
 * cell, the cells in a row, how many results are read, and how: `read` as the editor does, each result opened first and
 * all of them read after that, or `run` as the assistant does, all at once and none of them at its end before their rows
 * wait in little memory.
 * It writes what each cell of the last result shows: its length, its first and its last item, or the text in its place.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { createBoltClient } from "../../src/bolt-client";
import { boltServer } from "./bolt-server";
import { pack, Raw } from "./packstream";

const [key = "", count = "", cells = "", results = "", way = ""] = process.argv.slice(2);
const map = pack(key === "bytes" ? Buffer.alloc(16) : { [key]: 1 });
const head = Buffer.alloc(5, 0xd6);
head.writeUInt32BE(Number(count), 1);
const list = new Raw(Buffer.concat([head, ...Array.from({ length: Number(count) }, () => map)]));
const keys = Array.from({ length: Number(cells) }, (_, index) => `c${index}`);
/** What the rows of all the results may take while they wait for their ends. */
const WAITING_BYTES = 24 * 1024 * 1024;
let rowsSent = 0;
function* oneRow() {
  yield keys.map(() => list);
  rowsSent += 1;
}
/** Settles once each result's row was sent and what waits of them all is little: it never does where they wait as values. */
async function restIsLittle(): Promise<void> {
  const before = process.memoryUsage().heapUsed;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- the rows are read meanwhile.
    await sleep(20);
    if (rowsSent < Number(results)) continue;
    (globalThis as unknown as { gc(): void }).gc();
    if (process.memoryUsage().heapUsed < before + WAITING_BYTES) return;
  }
}
const ends = way === "run" ? { endsAfter: restIsLittle() } : {};
const server = await boltServer(() => ({ keys, rows: oneRow(), ...ends }));
const client = createBoltClient({ uri: server.uri, connectionTimeoutMs: 5_000, userAgent: "libredb-test" });
const options = { timeoutMs: 15_000, maxRows: 500 };
const all = Array.from({ length: Number(results) }, () => undefined);

/** What is shown of a row, so that nothing of it is kept. */
const shown = (row: readonly unknown[]) =>
  JSON.stringify(row.map((cell) => (Array.isArray(cell) ? [cell.length, cell[0], cell.at(-1)] : cell)));

let last: string | undefined;
if (way === "run") {
  const texts = await Promise.all(
    all.map(async () => shown(Object.values((await client.run("RETURN", options)).rows[0]!))),
  );
  last = texts.at(-1);
} else {
  const opened = await Promise.all(all.map(() => client.read("RETURN", options)));
  for (const { rows, unread } of opened) {
    if (rows.length > 0) last = shown(rows[0]!);
    for (let done = unread === undefined; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      const batch = await unread!.read();
      if (batch.rows.length > 0) last = shown(batch.rows[0]!);
      ({ done } = batch);
    }
    // oxlint-disable-next-line no-await-in-loop -- the results are read one after another.
    await unread?.close();
  }
}
console.log(last);
await client.close();
server.close();
