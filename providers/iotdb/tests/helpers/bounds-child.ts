/**
 * What tests/unit/bounds.test.ts runs in a process of its own, under a memory limit: messages that state far more than
 * they hold, and the largest and the most deceptive ones the package takes. Each prints how it ended and the most
 * memory the process ever had, in MiB.
 */
import { IotdbError } from "../../src/errors";
import { refuseWrite } from "../../src/read-only";
import { readerOf } from "../../src/reads";
import { rowsOf } from "../../src/rows";
import type { HeadColumn, Session } from "../../src/session";
import { readStatement } from "../../src/statement";
import { decodeReply } from "../../src/thrift";
import { openTransport } from "../../src/transport";
import { FakeSocket } from "./socket";
import { encodeBlock, fieldsOf, reply } from "./wire";

const MIB = 1_048_576;
const MOST = 64 * MIB - 1_024;

const headOf = (type: string, count: number): HeadColumn[] =>
  Array.from({ length: count }, (_, place) => ({ name: `c${place}`, type, place }));

/** A block of 32-bit columns that hold only nulls, a bit each. */
function nulls(columns: number, rows: number): Buffer {
  const bits = Math.ceil(rows / 8);
  const heads = 9 + 2 * columns;
  const block = Buffer.alloc(heads + 10 + columns * (1 + bits), 0xff);
  block.writeInt32BE(columns, 0);
  block.fill(1, 4, 4 + columns);
  block.writeInt32BE(rows, 4 + columns);
  block[8 + columns] = 4;
  block.fill(1, 9 + columns, heads);
  // The time is one value for all rows.
  block.set([2, 0], heads);
  for (let column = 0; column < columns; column += 1) block[heads + 10 + column * (1 + bits)] = 1;
  return block;
}

/** A block of texts whose `rows` rows all share one, which the block holds once. */
function shared(columns: number, rows: number, text: string): Buffer {
  const names = headOf("TEXT", columns);
  const block = encodeBlock(names, [names.map(() => text)], { repeated: names.map(({ place }) => place) });
  block.writeInt32BE(rows, 4 + columns);
  return block;
}

/** A block of one row whose 32-bit columns each list `count` nulls, a bit each. */
function lists(columns: number, count: number): Buffer {
  const heads = Buffer.alloc(9 + 2 * columns + 10);
  heads.writeInt32BE(columns, 0);
  heads.fill(1, 4, 4 + columns);
  heads.writeInt32BE(1, 4 + columns);
  // The time is one value for all rows.
  heads[8 + columns] = 4;
  heads.fill(5, 9 + columns, 9 + 2 * columns);
  heads[9 + 2 * columns] = 2;
  const column = Buffer.alloc(14 + Math.ceil(count / 8), 0xff);
  column[0] = 1;
  column.writeInt32BE(count, 1);
  column.writeInt32BE(1, column.length - 8);
  column.writeInt32BE(0, column.length - 4);
  return Buffer.concat([heads, ...Array.from({ length: columns }, () => column)]);
}

/** Columns that all name the first place of a block, as a statement that names one series again and again has. */
const again = (type: string, count: number): HeadColumn[] =>
  headOf(type, count).map((column) => ({ ...column, place: 0 }));

/** A session whose every statement answers `block`. */
const sessionOf = (columns: readonly HeadColumn[], block: Buffer): Session => ({
  precision: "ms",
  statement: async (statement) => ({
    head: { id: BigInt(1), statement, columns, first: { blocks: [block], more: false } },
  }),
  part: () => Promise.reject(new Error("no part follows")),
  end() {},
});

/** Reads the first rows of an editor's result whose one block is `block`. */
async function page(columns: readonly HeadColumn[], block: Buffer): Promise<string> {
  const source = await rowsOf({
    head: { id: BigInt(1), statement: "", columns, first: { blocks: [block], more: false } },
    part: () => Promise.reject(new Error("no part follows")),
    precision: "ms",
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

async function whole(columns: readonly HeadColumn[], block: Buffer): Promise<string> {
  const { rows } = await readerOf(sessionOf(columns, block), "ms", 1_000).whole("SHOW", 1_000_000);
  return `${rows.length} rows`;
}

/** Reads one answer after another in one call and keeps nothing of them. */
async function each(columns: readonly HeadColumn[], block: Buffer): Promise<string> {
  const read = readerOf(sessionOf(columns, block), "ms", 1_000);
  // oxlint-disable-next-line no-await-in-loop -- one answer after another, until the bound ends them.
  for (;;) await read.each("SHOW", () => {});
}

/** The answer to a request that is sent `chunks`. */
async function message(chunks: Iterable<Buffer>): Promise<string> {
  const socket = new FakeSocket();
  const failed = (kind: string) => () => new IotdbError("connection", kind);
  const transport = openTransport(socket, {
    maxFrameBytes: 64 * MIB,
    failures: {
      foreign: failed("foreign"),
      tooLarge: failed("too large"),
      unreadable: failed("unreadable"),
      lost: failed("lost"),
    },
  });
  for (const isFirst of [true, false]) {
    const answer = transport.request(Buffer.alloc(1));
    if (isFirst) socket.answer(Buffer.alloc(1));
    else for (const chunk of chunks) socket.emit("data", chunk);
    // oxlint-disable-next-line no-await-in-loop -- one request at a time.
    const { length } = await answer;
    if (!isFirst) return `${length} bytes`;
  }
  return "";
}

/** 64 MiB in pieces of the size a socket hands on, behind a length that states `length`. */
function* framed(length: number): Generator<Buffer> {
  const head = Buffer.alloc(4);
  head.writeInt32BE(length);
  yield head;
  for (let sent = 0; sent < 64; sent += 1) yield Buffer.alloc(MIB);
}

/** A list of as many empty texts as 64 MiB hold, as the blocks of a part. */
function emptyTexts(): Buffer {
  const count = Math.floor(MOST / 4);
  const body = Buffer.concat([reply("call", 1, {}).subarray(0, -1), Buffer.alloc(8 + count * 4 + 1)]);
  const at = reply("call", 1, {}).length - 1;
  body.set([15, 0, 3, 11], at);
  body.writeInt32BE(count, at + 4);
  return body;
}

/** Structs of one empty struct each, one inside the other. */
function deep(): Buffer {
  const level = Buffer.from([12, 0, 1]);
  return Buffer.concat([reply("call", 1, {}).subarray(0, -1), Buffer.alloc(MOST, level), fieldsOf({})]);
}

const statement = (text: string) => async () => {
  const read = (dialect: "tree" | "table") => {
    const answer = readStatement(text, dialect);
    const sent = "sent" in answer ? "sent" : "refused";
    return `${sent} ${refuseWrite(text, dialect, "2.0.12") === undefined ? "sent" : "refused"}`;
  };
  return `${read("tree")}, ${read("table")}`;
};

const cases: Readonly<Record<string, () => Promise<string>>> = {
  "nulls of one column": () => page(headOf("INT32", 1), nulls(1, 1_000_000)),
  "nulls of many columns": () => page(headOf("INT32", 10_000), nulls(10_000, 50_000)),
  "shared of many columns": () => page(headOf("TEXT", 10_000), shared(10_000, 1_000_000, "a")),
  "shared and long": () => page(headOf("TEXT", 1), shared(1, 1_000_000, "a".repeat(MIB))),
  "one long text many times": () => page(again("TEXT", 200), shared(1, 1, "a".repeat(MIB))),
  "one text many times": () => page(again("TEXT", 10_000), shared(1, 1, "a".repeat(1_000))),
  "one list many times": () => page(again("INT32", 10_000), lists(1, 1_000_000)),
  "many lists": () => page(headOf("INT32", 200), lists(200, 1_000_000)),
  "whole and many times": () => whole(again("TEXT", 64), shared(1, 1, "a".repeat(2 * MIB))),
  "whole and shared": () => whole(headOf("TEXT", 1), shared(1, 1_000_000, "a".repeat(65_536))),
  "whole and small": () => whole(headOf("TEXT", 1), shared(1, 1_000_000, "")),
  "each and shared": () => each(headOf("TEXT", 64), shared(64, 1_000_000, "")),
  "a frame as it comes": () => message(framed(64 * MIB)),
  "a frame that states more": () => message(framed(64 * MIB + 1)),
  "a frame that states less than nothing": () => message(framed(-1)),
  "empty texts": async () => `${decodeReply(emptyTexts(), "call", 1).list(3)!.count} texts`,
  deep: async () => `${decodeReply(deep(), "call", 1)}`,
  "long statement": statement(`select ${"(".repeat(1_000_000)}`),
  calls: statement(`select ${"a(".repeat(500_000)}`),
  words: statement(`select ${"not ".repeat(250_000)}`),
  signs: statement(`select ${"*.".repeat(500_000)}`),
  names: statement(`select ${'"" '.repeat(330_000)}`),
  "open comments": statement(`select ${"/*".repeat(500_000)}`),
  comments: statement(`select 1 ${"/**/".repeat(250_000)}`),
  "statement too long": statement("é".repeat(8 * MIB)),
};

const run = cases[process.argv[2] as string] as () => Promise<string>;
const started = performance.now();
const outcome = await run().catch((error: unknown) => {
  if (error instanceof IotdbError) return `${error.kind}: ${error.message}`;
  throw error;
});
console.log(
  JSON.stringify({
    outcome,
    mib: Math.round(process.resourceUsage().maxRSS / 1_024),
    ms: Math.round(performance.now() - started),
  }),
);
