/** A whole run in a child of Node.js with a small heap: what is held is one block, however many are read. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { number, text } from "../helpers/cells";
import { type Cell, type FakeGoogle, fakeGoogle, spreadsheetOf } from "../helpers/fake-google-sheets";
import { type NodeChild, nodeChild } from "../helpers/node-child";

const BOUND_MS = 60_000;
/** 40 blocks in the live check, and 25 here. */
const ROWS = Number(process.env.GOOGLESHEETS_MEMORY_ROWS ?? 48_000);
/** Twice what a run with one block at a time was seen to end in; one that keeps all 25 needs more than 160. */
const HEAP_MIB = 96;
const COLUMNS = 25;

let child: NodeChild;
let google: FakeGoogle;
beforeAll(async () => {
  child = await nodeChild();
  const kinds: readonly ((row: number) => Cell)[] = [
    (row) => number(row),
    (row) => text(`a text of row ${row}`),
    (row) => number(46_000 + (row % 900), "DATE", "yyyy-mm-dd"),
    (row) => number(row / 7, "CURRENCY", "$#,##0.00"),
  ];
  google = await fakeGoogle(
    spreadsheetOf({
      id: 0,
      title: "Large",
      rows: ROWS,
      columns: COLUMNS,
      make: (row, column) => (row === 0 ? text(`c${column}`) : (kinds[column % 4] as (row: number) => Cell)(row)),
    }),
  );
}, BOUND_MS);
afterAll(async () => {
  await google.close();
  child.remove();
});

test(
  "a run over many blocks stays within the memory of one",
  async () => {
    const printed = (await child.run(
      `
const origin = { scheme: "http", host: "127.0.0.1", port: ${google.port} };
const record = impl({ tokenOrigin: origin, apiOrigin: origin });
const { handle } = await record.open(opening());
const { results: [source] } = await record.console.execute(handle, { statement: '{"sheet": "Large"}', page: { unlimited: true } }, call());
let rows = 0;
for (let done = false; !done;) {
  const batch = await source.next({ maxRows: 1000, maxBytes: 8000000, measure: () => 1 });
  rows += batch.rows.length;
  done = batch.done;
}
await source.close();
await record.close(handle, call());
console.log(JSON.stringify({ rows, mib: Math.round(process.resourceUsage().maxRSS / 1024), ms: Math.round(performance.now()) }));`,
      {},
      HEAP_MIB,
    )) as {
      rows: number;
      mib: number;
      ms: number;
    };
    if (process.env.GOOGLESHEETS_MEMORY_ROWS !== undefined) process.stdout.write(`${JSON.stringify(printed)}\n`);
    expect(printed.rows).toBe(Math.min(ROWS - 1, 40 * 1_999));
  },
  BOUND_MS,
);
