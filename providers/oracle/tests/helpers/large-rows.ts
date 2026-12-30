/**
 * The child of tests/integration/large-result.test.ts, run with `--expose-gc`: reads 8 rows of over 1 MiB through the
 * source of one statement, each only after the one before was dropped, and prints how many came and the most of the
 * rows sent before that were still held while the next one was being fetched.
 */
import { BATCH_MAX_BYTES, encodedRowBytes, readerSource } from "@libredb/provider-sdk/calls";
import oracledb from "oracledb";
import { Lane, Run } from "../../src/run";

const ROWS = 8;
const sent: WeakRef<object>[] = [];
let held = 0;

/** The next row: a list of numbers past the size from which each row is fetched alone. */
const row = () => {
  const value = Array.from({ length: 200_000 }, () => sent.length);
  sent.push(new WeakRef(value));
  return [value];
};

const connection = {
  execute: async () => ({
    metaData: [{ name: "C", dbType: oracledb.DB_TYPE_CLOB }],
    resultSet: {
      metaData: [],
      getRows: async (count: number) => {
        // A driver answers over the network, so its rows come in a turn of their own.
        await new Promise((resolve) => setTimeout(resolve, 1));
        globalThis.gc!();
        held = Math.max(held, sent.filter((value) => value.deref() !== undefined).length);
        // The first part asks for two rows, and gets a small one beside a large one.
        return count === 2 ? [["a"], row()] : sent.length < ROWS ? [row()] : [];
      },
      close: async () => {},
    },
  }),
} as unknown as oracledb.Connection;

const run = new Run(
  async () => new Lane(connection),
  async () => {},
);
const { reader } = await run.answer({ text: "SELECT c FROM t", binds: [], options: {}, formsOf: () => [] });
const source = readerSource([{ name: "C" }], reader!);

let rows = 0;
/** One batch, counted and dropped before the next is asked for: an async function would keep it. */
const next = (): Promise<boolean> =>
  source
    .next({ maxRows: 100, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes, readsNextRowBytes: true })
    .then((batch) => {
      rows += batch.rows.filter(([value]) => Array.isArray(value)).length;
      return batch.done;
    });
// oxlint-disable-next-line no-await-in-loop -- one batch after the other.
while (!(await next()));
process.stdout.write(JSON.stringify({ rows, held }));
