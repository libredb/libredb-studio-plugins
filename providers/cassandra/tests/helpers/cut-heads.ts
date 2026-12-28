/**
 * A rows result whose rows are not to be read, handed to the driver's two reading streams in parts that end at every
 * byte of its head: what comes out must not depend on where the parts end. `runCutHeads` is run by Bun and by Node.js,
 * whose buffers refuse a read past their end each in its own way.
 */
import type { Transform } from "node:stream";
// @ts-expect-error -- a file of the driver's own, which it declares no types for.
import driverStreams from "cassandra-driver/lib/streams";
import { cqlString, frame, int } from "./fake-peer";
import { headOf, type RowsBody, rowsBody, TYPE } from "./rows-body";

/** What the driver hands on of a frame: its result or its failure, and its end. */
interface Item {
  readonly header: { readonly streamId: number };
  readonly error?: Error;
  readonly result?: {
    readonly rowLength?: number;
    readonly meta?: { readonly columns?: readonly { readonly name: string }[]; readonly pageState?: Buffer };
    readonly flags?: { readonly warnings?: readonly string[] };
  };
  readonly schemaChange?: { readonly table?: string };
  readonly frameEnded?: true;
}

const streams = driverStreams as {
  readonly Protocol: new (options: object) => Transform;
  readonly Parser: new (
    options: object,
    encoder: undefined,
  ) => Transform & { setOptions(streamId: number, options: { maxRowsLength: number }): void };
};

const RESULT = 0x08;
const HEADER_BYTES = 9;
/** The longest result whose rows are read: longer than any head here, shorter than any of the results. */
const MAX_ROWS_LENGTH = 1000;

/** Columns whose names alone are longer than the bound. */
const LONG_HEAD: RowsBody = {
  columns: Array.from({ length: 4 }, (_, n) => [`${n}`.padEnd(300, "c"), TYPE.varchar] as const),
  rows: [["a", "b", "c", "d"]],
};

/** Rows whose bytes, read from the first of them, are a result of the kind Rows without a column. */
const ECHO: RowsBody = { columns: [["n", TYPE.varchar]], rows: [["\u0000\u0000"], [""], ["x".repeat(1100)]] };

const RESULTS: Record<string, { readonly result: RowsBody; readonly warned?: boolean }> = {
  "one table, one page": {
    result: { columns: [["n", TYPE.int]], rows: Array.from({ length: 300 }, (_, n) => [int(n)]) },
  },
  "a page state, warnings, and every column under its table": {
    result: {
      columns: [
        ["n", TYPE.int],
        ["\u011f\u4e16\u{1f600}", TYPE.varchar],
        ["list", Buffer.concat([Buffer.from([0x00, 0x20]), TYPE.varchar])],
        ["map", Buffer.concat([Buffer.from([0x00, 0x21]), TYPE.varchar, TYPE.int])],
      ],
      rows: Array.from({ length: 60 }, (_, n) => [int(n), "x".repeat(30), null, null]),
      pageState: Buffer.from("0123456789abcdef", "hex"),
      globalTable: false,
    },
    warned: true,
  },
  "columns longer than the bound": { result: LONG_HEAD },
  "rows that read as a result": { result: ECHO },
};

/** A result of the kind SCHEMA_CHANGE that is as long, which has no rows to drop: it is read as any other. */
const SCHEMA_CHANGE = Buffer.concat([int(5), ...["UPDATED", "TABLE", "app", "t".repeat(1200)].map(cqlString)]);

export interface CutHeads {
  readonly name: string;
  /** How many ways the result was cut. */
  readonly cuts: number;
  /** What came out, each different outcome once. */
  readonly outcomes: readonly string[];
}

/** What the driver answers for a head of which more than the bound came, and the rest did not. */
export async function readUnendedHead(): Promise<string | undefined> {
  const text = frame(4, 1, RESULT, rowsBody(LONG_HEAD));
  const parts = Array.from({ length: 12 }, (_, index) => (index + 1) * 100);
  const items = JSON.parse(await read(text.subarray(0, 1200), parts)) as { error?: string }[];
  return items[0]?.error;
}

/** What the driver's streams answer for `text`, handed to them in parts that end at `ends`. */
async function read(text: Buffer, ends: readonly number[]): Promise<string> {
  const protocol = new streams.Protocol({ objectMode: true });
  const parser = new streams.Parser({ objectMode: true }, undefined);
  parser.setOptions(1, { maxRowsLength: MAX_ROWS_LENGTH });
  const items: unknown[] = [];
  const ended = new Promise((resolve, reject) => {
    parser.on("end", resolve);
    parser.on("error", reject);
    protocol.on("error", reject);
  });
  protocol.pipe(parser).on("data", ({ header, error, result, schemaChange, frameEnded }: Item) => {
    items.push({
      stream: header.streamId,
      error: error?.message,
      schemaChange: schemaChange?.table?.length,
      rows: result?.rowLength,
      columns: result?.meta?.columns?.map(({ name }) => name),
      pageState: result?.meta?.pageState?.toString("hex"),
      warnings: result?.flags?.warnings,
      frameEnded,
    });
  });
  let from = 0;
  for (const end of [...ends, text.length]) {
    protocol.write(text.subarray(from, end));
    from = end;
  }
  protocol.end();
  await ended;
  return JSON.stringify(items);
}

export async function runCutHeads(): Promise<CutHeads[]> {
  const bodies = Object.entries(RESULTS).map(([name, { result, warned }]) => {
    const warnings = warned ? Buffer.concat([Buffer.from([0x00, 0x01]), cqlString("a warning")]) : Buffer.alloc(0);
    const body = Buffer.concat([warnings, rowsBody(result)]);
    return { name, body, flags: warned ? 0x08 : 0, headLength: warnings.length + headOf(result).length };
  });
  return Promise.all(
    [...bodies, { name: "a schema change", body: SCHEMA_CHANGE, flags: 0, headLength: 20 }].map(
      async ({ name, body, flags, headLength }) => {
        const answer = frame(4, 1, RESULT, body);
        answer[1] = flags;
        // The next answer on the connection stands right behind it.
        const text = Buffer.concat([answer, frame(4, 2, 0x02, Buffer.alloc(0))]);
        const head = HEADER_BYTES + headLength;
        const cuts = [
          [],
          ...Array.from({ length: head + 1 }, (_, index) => [index + 1]),
          Array.from({ length: text.length - 1 }, (_, index) => index + 1),
        ];
        const outcomes = await Promise.all(cuts.map((ends) => read(text, ends)));
        return { name, cuts: cuts.length, outcomes: [...new Set(outcomes)] };
      },
    ),
  );
}
