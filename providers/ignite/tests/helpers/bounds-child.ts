/**
 * What tests/unit/bounds.test.ts runs in a process of its own, under a memory limit: messages that state far more than
 * they hold, and the largest and the most deceptive ones the package takes. Each prints how it ended and the most
 * memory the process ever had, in MiB.
 */
import { EventEmitter } from "node:events";
import { Reader } from "../../src/codec";
import { IgniteError } from "../../src/errors";
import { type Part, readPart } from "../../src/parts";
import { refuseWrite } from "../../src/read-only";
import { readerOf } from "../../src/reads";
import { refusalOf } from "../../src/refusals";
import { rowsOf } from "../../src/rows";
import type { Session } from "../../src/session";
import { checkText } from "../../src/statement";
import { createTransport } from "../../src/transport";

const MIB = 1_048_576;

/** A part whose cells all are the bytes of `cell`. */
function filled(rows: number, columns: number, cell: Buffer, more = false): Buffer {
  const bytes = Buffer.alloc(4 + rows * columns * cell.length + 1);
  bytes.fill(cell, 4, bytes.length - 1);
  bytes.writeInt32LE(rows, 0);
  bytes[bytes.length - 1] = Number(more);
  return bytes;
}
const NULL_CELL = Buffer.from([101]);

function sessionOf(parts: () => Buffer): Session {
  return {
    node: "n",
    statement: () => Promise.reject(new Error("no statement is sent")),
    next: async () => new Reader(parts()),
    end() {},
  };
}

/** Reads the first rows of an editor's result whose parts are `parts`. */
async function page(columns: number, first: Buffer, next: () => Buffer): Promise<string> {
  const { source } = await rowsOf({
    session: sessionOf(next),
    answer: { cursor: BigInt(1), columns: Array.from({ length: columns }, (_, at) => `c${at}`) },
    part: readPart(new Reader(first), columns, 128),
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

/** Reads one of the package's own answers of `columns` columns, over parts without an end. */
async function whole(columns: number, part: Buffer): Promise<string> {
  const session: Session = {
    ...sessionOf(() => part),
    statement: async () => ({
      cursor: BigInt(1),
      columns: Array.from({ length: columns }, () => "c"),
      part: new Reader(part),
    }),
  };
  const { rows } = await readerOf(session)("SELECT", 1_000_000_000);
  return `${rows.length} rows`;
}

function parts(columns: number, bytes: Buffer): string {
  const part: Part = readPart(new Reader(bytes), columns, 1_024);
  return `${part.rows} rows`;
}

/** Feeds a connection that was greeted `chunks` and answers how its one request ends. */
async function messages(chunks: Iterable<Buffer>): Promise<string> {
  const socket = Object.assign(new EventEmitter(), { write: () => true, destroy() {} });
  const transport = createTransport(socket as never);
  const greeting = transport.greet(Buffer.from([1]));
  socket.emit("data", Buffer.from([1, 0, 0, 0, 1]));
  await greeting;
  const asked = transport.ask(() => Buffer.from([1]));
  for (const chunk of chunks) socket.emit("data", chunk);
  const answer = await asked;
  return "status" in answer
    ? refusalOf(answer, { sql: "", schema: undefined, secretForms: ["secret"] }).message
    : "read";
}

function* endless(length: number): Generator<Buffer> {
  const head = Buffer.alloc(4);
  head.writeInt32LE(length);
  yield head;
  for (let sent = 0; sent < 512; sent += 1) yield Buffer.alloc(MIB);
}

/** An answer that refuses, with a text of `size` bytes. */
function refusing(size: number): Buffer {
  const bytes = Buffer.alloc(4 + 10 + 4 + 5 + size, "\\");
  bytes.writeInt32LE(bytes.length - 4, 0);
  bytes.writeBigInt64LE(BigInt(1), 4);
  bytes.writeInt16LE(1, 12);
  bytes.writeInt32LE(1, 14);
  bytes[18] = 9;
  bytes.writeInt32LE(size, 19);
  return bytes;
}

const statement = (text: string) => async () =>
  "refusal" in checkText(text)
    ? "refused"
    : `sent,${refuseWrite(true, text, { version: "2.18.0" }) === undefined ? "sent" : "refused"}`;

const cases: Readonly<Record<string, () => string | Promise<string>>> = {
  "rows stated": () => parts(1, Buffer.from([0xff, 0xff, 0xff, 0x7f, 0])),
  "ten thousand columns": () =>
    page(10_000, filled(128, 10_000, NULL_CELL, true), () => filled(128, 10_000, NULL_CELL, true)),
  "long rows": () => {
    const cell = Buffer.alloc(5 + 400 * 1_024, "x");
    cell[0] = 9;
    cell.writeInt32LE(400 * 1_024, 1);
    return page(1, filled(128, 1, cell, true), () => filled(128, 1, cell, true));
  },
  "whole narrow": () => whole(10_000, filled(1_024, 10_000, NULL_CELL, true)),
  "values in values": () => {
    const nested = Buffer.alloc(60 * MIB, 101);
    for (let at = 4; at + 6 < nested.length; at += 6) {
      nested[at] = 24;
      nested.writeInt32LE(1, at + 1);
    }
    nested.writeInt32LE(1, 0);
    return parts(1, nested);
  },
  "elements stated": () => {
    const array = Buffer.from([1, 0, 0, 0, 14, 0xff, 0xff, 0xff, 0x7f, 0]);
    return parts(1, array);
  },
  "length stated": () => messages(endless(0x7fffffff)),
  "endless answer": () => messages(endless(64 * MIB)),
  "long refusal": () => messages([refusing(60 * MIB)]),
  "open brackets": statement(`SELECT ${"(".repeat(1_000_000)}`),
  "open quotes": statement(`SELECT ${"'\\'".repeat(300_000)}`),
  "open comments": statement(`SELECT ${"/*".repeat(500_000)}`),
  "double quotes": statement(`SELECT ${'"'.repeat(1_000_000)}`),
  "column lists": statement(`SELECT ${"a(b".repeat(300_000)}`),
  "with lists": statement(`WITH ${"(".repeat(500_000)}${")".repeat(500_000)}`),
  "with brackets": statement(`WITH a ${"() (".repeat(200_000)}`),
};

const run = cases[process.argv[2] as string]!;
let outcome: string;
try {
  outcome = await run();
} catch (error) {
  if (!(error instanceof IgniteError)) throw error;
  outcome = `${error.kind}: ${error.message}`;
}
console.log(
  JSON.stringify({
    outcome,
    mib: Math.round(process.resourceUsage().maxRSS / 1_024),
  }),
);
