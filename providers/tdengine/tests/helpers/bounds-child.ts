/**
 * What tests/unit/bounds.test.ts runs in a process of its own, under a memory limit: messages that state far more than
 * they hold, and the largest and the most deceptive ones the package takes. Each prints how it ended and the most
 * memory the process ever had, in MiB.
 */
import { EventEmitter } from "node:events";
import { readBlock } from "../../src/block";
import { TdengineError } from "../../src/errors";
import { readerOf } from "../../src/reads";
import { rowsOf } from "../../src/rows";
import type { HeadColumn, Session } from "../../src/session";
import { checkText } from "../../src/statement";
import { refuseWrite } from "../../src/read-only";
import { openWebSocket } from "../../src/websocket";

const MIB = 1_048_576;
const MOST = 64 * MIB - 1_024;

/** A block of `rows` rows whose columns, all of `type`, hold only nulls and take `perRow` bytes a row for them. */
function nulls(type: number, columns: number, rows: number, perRow: number): Buffer {
  const bitmap = Math.ceil(rows / 8);
  const heads = 28 + columns * 9;
  const block = Buffer.alloc(heads + columns * (bitmap + rows * perRow) + 1, 0);
  block.writeInt32LE(block.length, 4);
  block.writeInt32LE(rows, 8);
  block.writeInt32LE(columns, 12);
  for (let column = 0; column < columns; column += 1) {
    block[28 + column * 5] = type;
    block.writeInt32LE(rows * perRow, 28 + columns * 5 + column * 4);
    const at = heads + column * (bitmap + rows * perRow);
    block.fill(0xff, at, at + bitmap);
  }
  return block;
}

const headOf = (type: number, count: number): HeadColumn[] =>
  Array.from({ length: count }, (_, at) => ({ name: `c${at}`, type, precision: 0, scale: 0 }));

function sessionOf(columns: readonly HeadColumn[], blocks: readonly Buffer[]): Session {
  const left = [...blocks];
  return {
    version: "",
    statement: () => Promise.resolve({ head: { id: BigInt(1), columns } }),
    block: () => Promise.resolve(left.shift()),
    end() {},
  };
}

/** Reads the first rows of an editor's result whose one block is `block`. */
async function page(columns: readonly HeadColumn[], block: Buffer): Promise<string> {
  const session = sessionOf(columns, [block]);
  const source = await rowsOf({
    session,
    head: { id: BigInt(1), columns },
    page: { limit: 501, offset: 0 },
    closed() {},
  });
  let rows = 0;
  for (let done = false; !done;) {
    const batch = await source.next({ maxRows: 100, maxBytes: MIB, measure: () => 1 });
    rows += batch.rows.length;
    ({ done } = batch);
  }
  await source.close();
  return `${rows} rows`;
}

/** A block of one column of text whose `rows` rows all point at the same 65,533 bytes. */
function sharedText(rows: number): Buffer {
  const size = 65_533;
  const at = 28 + 9;
  const block = Buffer.alloc(at + rows * 4 + 2 + size + 1);
  block.writeInt32LE(1, 0);
  block.writeInt32LE(block.length, 4);
  block.writeInt32LE(rows, 8);
  block.writeInt32LE(1, 12);
  block[28] = 8;
  block.writeInt32LE(2 + size, 33);
  block.writeUInt16LE(size, at + rows * 4);
  block.fill("a", at + rows * 4 + 2, block.length - 1);
  return block;
}

async function whole(columns: readonly HeadColumn[], blocks: readonly Buffer[]): Promise<string> {
  const { rows } = await readerOf(sessionOf(columns, blocks))("SELECT", 10_001);
  return `${rows.length} rows`;
}

/** Reads three answers in one call, each of which the bound of one answer lets through. */
async function call(columns: readonly HeadColumn[], block: Buffer): Promise<string> {
  let sent = false;
  const read = readerOf({
    ...sessionOf(columns, []),
    block() {
      sent = !sent;
      return Promise.resolve(sent ? block : undefined);
    },
  });
  const first = [await read("SELECT", 10_001), await read("SELECT", 10_001)];
  return await read("SELECT", 10_001).then(
    () => "three answers",
    (error: Error) => `${first.length} answers, then ${error.message}`,
  );
}

/** Feeds a connection `chunks` behind an upgrade and answers how its first message ends. */
async function message(chunks: Iterable<Buffer>): Promise<string> {
  const socket = Object.assign(new EventEmitter(), {
    write: () => true,
    pause() {},
    resume() {},
    destroy() {},
  });
  const error = (kind: string) => () => new TdengineError("connection", kind);
  const connection = openWebSocket(socket, {
    request: { host: "h", path: "/", userAgent: "t" },
    bounds: { headBytes: 16_384, headTimeoutMs: 60_000, textBytes: 4 * MIB, binaryBytes: 64 * MIB },
    failures: {
      refused: error("refused"),
      silent: error("silent"),
      unreadable: error("unreadable"),
      tooLarge: error("too large"),
      lost: error("lost"),
    },
  });
  for (const chunk of chunks) socket.emit("data", chunk);
  try {
    await connection.ready;
    return "ready";
  } finally {
    connection.end(new TdengineError("connection", "over"));
  }
}

function* endlessHead(): Generator<Buffer> {
  yield Buffer.from("HTTP/1.1 101 Switching Protocols\r\n");
  for (let line = 0; line < 100_000; line += 1) yield Buffer.from(`x-${line}: ${"y".repeat(1_000)}\r\n`);
}

const statement = (text: string) => () =>
  Promise.resolve(
    [checkText(text), refuseWrite(true, text, "3.4.4.2")]
      .map((each) => (each === undefined ? "sent" : "refused"))
      .join(),
  );

const cases: Readonly<Record<string, () => Promise<string>>> = {
  narrowest: () => page(headOf(1, 1), nulls(1, 1, Math.floor((MOST * 8) / 9), 1)),
  wide: () => page(headOf(1, 10_000), nulls(1, 10_000, 5_000, 1)),
  unknown: () => page(headOf(99, 10_000), nulls(99, 10_000, 50_000, 0)),
  "whole unknown": () => whole(headOf(99, 10_000), [nulls(99, 10_000, 10_000, 0)]),
  "whole large": () => whole(headOf(1, 1_000), [nulls(1, 1_000, 10_000, 1), nulls(1, 1_000, 10_000, 1)]),
  "whole shared": () => whole(headOf(8, 1), [sharedText(10_000)]),
  "whole call": () => call(headOf(1, 1_000), nulls(1, 1_000, 1_400, 1)),
  "rows stated": async () => {
    const block = nulls(1, 1, 8, 1);
    block.writeInt32LE(0x7fffffff, 8);
    readBlock(block, headOf(1, 1));
    return "read";
  },
  "length stated": async () => {
    const block = nulls(8, 1, 8, 4);
    block.writeInt32LE(0x7fffffff, 33);
    readBlock(block, headOf(8, 1));
    return "read";
  },
  "head of lists": async () => {
    const text = `[${"[],".repeat(Math.floor((4 * MIB) / 3) - 1)}[]]`;
    return `${(JSON.parse(text) as unknown[]).length > 1_000_000}`;
  },
  "endless head": () => message(endlessHead()),
  "long statement": statement(`select ${"(".repeat(4_000_000)}`),
  "open quotes": statement(`select ${"'\\'".repeat(1_000_000)}`),
  "open comments": statement(`select ${"/*".repeat(2_000_000)}`),
};

const run = cases[process.argv[2] as string] as () => Promise<string>;
const outcome = await run().catch((error: unknown) => {
  if (error instanceof TdengineError) return `${error.kind}: ${error.message}`;
  throw error;
});
console.log(JSON.stringify({ outcome, mib: Math.round(process.resourceUsage().maxRSS / 1_024) }));
