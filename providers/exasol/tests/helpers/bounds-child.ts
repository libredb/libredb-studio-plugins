/**
 * What tests/unit/bounds.test.ts runs in a process of its own, under a memory limit: the largest and the most deceptive
 * messages the package takes, and texts of an editor without an end. Each prints how it ended and the most memory the
 * process ever had, in MiB.
 */
import { EventEmitter } from "node:events";
import { readAnswer, statementAnswer } from "../../src/answers";
import { ExasolError } from "../../src/errors";
import { refuseWrite } from "../../src/read-only";
import { readerOf } from "../../src/reads";
import { rowsOf } from "../../src/rows";
import { checkText } from "../../src/statement";
import { openWebSocket } from "../../src/websocket";
import { serverHead } from "./frames";

const MIB = 1_048_576;
const MOST = 80 * MIB;
const FORMATS = { numericCharacters: ".,", datetimeFormat: "YYYY-MM-DD HH24:MI:SS.FF6" };

/** Feeds a connection `chunks` behind an upgrade and answers its first message, as a session takes it. */
async function received(chunks: Iterable<Buffer>, isUpgraded = true): Promise<Buffer> {
  let ask = "";
  const socket = Object.assign(new EventEmitter(), {
    write: (head: Uint8Array) => ((ask += Buffer.from(head).toString()), true),
    pause() {},
    resume() {},
    destroy() {},
  });
  const error = (kind: string) => () => new ExasolError("connection", kind);
  const connection = openWebSocket(socket, {
    request: { host: "h", path: "/", userAgent: "t" },
    bounds: { headBytes: 16_384, headTimeoutMs: 60_000, messageBytes: MOST },
    failures: {
      refused: error("refused"),
      silent: error("silent"),
      unreadable: error("unreadable"),
      tooLarge: error("too large"),
      lost: error("lost"),
    },
  });
  const over = new ExasolError("connection", "over");
  try {
    if (isUpgraded) {
      const { createHash } = await import("node:crypto");
      const key = /^Sec-WebSocket-Key: (\S+)$/im.exec(ask)?.[1] ?? "";
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      const head = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`;
      socket.emit("data", Buffer.from(head));
      await connection.ready;
    }
    const message = isUpgraded ? connection.next() : connection.ready.then(() => Buffer.alloc(0));
    message.catch(() => {});
    for (const chunk of chunks) socket.emit("data", chunk);
    return await message;
  } finally {
    connection.end(over);
  }
}

/** One message in parts of a mebibyte, as a socket hands them on. */
function* whole(message: Buffer): Generator<Buffer> {
  yield serverHead(message.length);
  for (let at = 0; at < message.length; at += MIB) yield message.subarray(at, at + MIB);
}

/** An answer of `rows` rows with `columns` columns, each cell `cell`. */
function answerOf(columns: number, rows: number, cell: string): Buffer {
  const column = `{"name":"C","dataType":{"type":"VARCHAR","size":2000000}}`;
  const head = Buffer.from(
    `{"status":"ok","responseData":{"numResults":1,"results":[{"resultType":"resultSet","resultSet":{"numColumns":${columns},"numRows":${rows},"numRowsInMessage":${rows},"columns":[${Array(columns).fill(column).join()}],"data":[`,
  );
  const size = rows * (cell.length + 1) + 1;
  const bytes = Buffer.alloc(head.length + columns * (size + 1) - 1 + 5);
  head.copy(bytes);
  let at = head.length;
  for (let index = 0; index < columns; index += 1) {
    if (index > 0) bytes[at++] = 0x2c;
    bytes[at] = 0x5b;
    bytes.fill(`${cell},`, at + 1, at + size);
    bytes[at + size - 1] = 0x5d;
    at += size;
  }
  bytes.write("]}}]}", at);
  return Buffer.concat([bytes, Buffer.from("}")]);
}

const headOf = (message: Buffer) => {
  const answer = readAnswer(message);
  if (!("results" in answer)) throw new Error("no answer");
  const told = statementAnswer(answer);
  if (!("head" in told)) throw new Error("no rows");
  return told.head;
};
const noMore = () => Promise.reject(new Error("no more was to be asked for"));

/** Reads the first rows of an editor's result as Studio does. */
async function page(message: Buffer, limit: number): Promise<string> {
  const head = headOf(await received(whole(message)));
  const source = rowsOf({
    session: { formats: FORMATS, rowsFrom: noMore },
    head,
    page: { limit, offset: 0 },
    stopped: () => undefined,
    closed() {},
  });
  let rows = 0;
  for (let done = false; !done;) {
    const batch = await source.next({ maxRows: 100, maxBytes: 4 * MIB, measure: () => 1, readsNextRowBytes: true });
    rows += batch.rows.length;
    ({ done } = batch);
  }
  await source.close();
  return `${rows} rows`;
}

async function own(message: Buffer): Promise<string> {
  const head = headOf(await received(whole(message)));
  const read = readerOf({ formats: FORMATS, rowsFrom: noMore, execute: async () => ({ head }) });
  return `${(await read("SELECT", 1_000_000)).length} rows`;
}

function* endless(): Generator<Buffer> {
  for (let part = 0; part < 200; part += 1) {
    yield serverHead(MIB, part === 0 ? 0x01 : 0x00);
    yield Buffer.alloc(MIB, 0x20);
  }
}

function* endlessHead(): Generator<Buffer> {
  yield Buffer.from("HTTP/1.1 101 Switching Protocols\r\n");
  for (let line = 0; line < 100_000; line += 1) yield Buffer.from(`x-${line}: ${"y".repeat(1_000)}\r\n`);
}

const statement = (text: string) => async () =>
  [checkText(text), refuseWrite(true, text, "2026.2.0")]
    .map((each) => (each === undefined ? "sent" : "refused"))
    .join();

const cases: Readonly<Record<string, () => Promise<string>>> = {
  "wide rows": () => page(answerOf(1, 78, `"${"w".repeat(MIB)}"`), 501),
  "escaped rows": () => page(answerOf(1, 39, `"${String.raw`\"`.repeat(MIB)}"`), 501),
  "narrow rows": () => page(answerOf(1, 38 * MIB, "1"), 501),
  "short texts": () => page(answerOf(60, 230_000, `"ab"`), 501),
  nulls: () => page(answerOf(10_000, 1_600, "null"), 501),
  "own nulls": () => own(answerOf(10_000, 1_600, "null")),
  "deep lists": async () => {
    const lists = Buffer.alloc(78 * MIB, 0x5b);
    lists.write(`{"status":"ok","other":`);
    return `${"failure" in readAnswer(await received(whole(lists)))}`;
  },
  endless: async () => `${(await received(endless())).length} bytes`,
  "endless head": async () => `${(await received(endlessHead(), false)).length} bytes`,
  "long statement": statement(`select ${"(".repeat(4_000_000)}`),
  "open quotes": statement(`select ${"'a''".repeat(1_000_001)}`),
  "open comments": statement(`select ${"/*".repeat(2_000_000)}`),
};

const outcome = await (cases[process.argv[2] as string] as () => Promise<string>)().catch((error: unknown) => {
  if (error instanceof ExasolError) return `${error.kind}: ${error.message}`;
  throw error;
});
console.log(JSON.stringify({ outcome, mib: Math.round(process.resourceUsage().maxRSS / 1_024) }));
