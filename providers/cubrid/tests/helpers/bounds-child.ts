/**
 * What tests/unit/codec-bounds.test.ts runs in a process of its own, under a memory limit: answers that state far more
 * than they hold, refusals as long as the server likes, and a large answer that comes in small pieces. It prints what
 * each came to and how long the slowest refusal took.
 */
import { connect, createServer } from "node:net";
import { charsetOf } from "../../src/charset";
import { ByteReader, decodeAnswer, decodeExecuted, decodePage, decodePrepared, type ReadCell } from "../../src/codec";
import { CubridError } from "../../src/errors";
import { SERVER_TEXT_READ_BYTES, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { ANSWER_MAX_BYTES, collectAnswer, Transport } from "../../src/transport";
import { cellReader } from "../../src/values";
import { COLLECTION, collectionOf, executed, fetched, int, prepared, TYPE } from "./wire";

const charset = charsetOf("utf-8");
const cells: ReadCell<unknown> = cellReader(() => charset);

const ended = async (work: () => unknown): Promise<string> => {
  try {
    return String(await work());
  } catch (error) {
    return error instanceof CubridError ? `${error.kind} ${error.name}` : `${error}`;
  }
};

/** What a request comes to at a server that answers `chunks`, each on its own. */
async function answered(chunks: readonly Buffer[]): Promise<string> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      const send = (at: number): void => {
        const chunk = chunks[at];
        if (chunk !== undefined) socket.write(chunk, () => send(at + 1));
      };
      send(0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const outcome = await ended(async () => {
    const transport = new Transport({ socket: connect(port, "127.0.0.1"), localPort: 0 });
    try {
      const answer = await transport.request(8, [], AbortSignal.timeout(8_000));
      return answer.failed ? "refused" : `read ${answer.body.left}`;
    } finally {
      transport.close();
    }
  });
  server.close();
  return outcome;
}

const headerOf = (length: number): Buffer => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(length);
  return header;
};
const inPieces = (bytes: Buffer, size: number): Buffer[] =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );

/** What an answer of `size` bytes comes to where each of them is a chunk of its own. */
function inSingleBytes(size: number): string {
  const answer = Buffer.concat([headerOf(size - 8), Buffer.alloc(size - 8, 7)]);
  const collect = collectAnswer({ maxBytes: size, tooLarge: () => new Error("too large") });
  for (let at = 0; at < size; at++) {
    const whole = collect(answer.subarray(at, at + 1));
    if (whole !== undefined) return `${at + 1 === size && whole.equals(answer) ? "read" : "cut at"} ${at + 1}`;
  }
  return "not read";
}

/** `bytes` with the number at `at` replaced. */
const stating = (bytes: Buffer, at: number, value: number): Buffer => {
  const changed = Buffer.from(bytes);
  changed.writeInt32BE(value, at);
  return changed;
};

function bodyOf(bytes: Buffer): ByteReader {
  const answer = decodeAnswer(bytes);
  if (answer.failed) throw new Error("a refusal");
  return answer.body;
}

const column = [{ name: "A", type: TYPE.varchar }];
const { columns } = decodePrepared(1, bodyOf(prepared(21, column)));
const COLUMNS_AT = 4 + 4 + 1 + 4 + 1;
const LABEL_AT = COLUMNS_AT + 4 + 2 + 2 + 4;
const RESULTS_AT = 4 + 1;
const row = fetched([["x"]], 1);
const ROWS_AT = 4;
const CELL_AT = ROWS_AT + 4 + 4 + 8;

const columnsStated = (at: number, value: number) => () =>
  ended(() => decodePrepared(1, bodyOf(stating(prepared(21, column), at, value))));
const rowsStated = (at: number, value: number) => () =>
  ended(() => decodePage(bodyOf(stating(row, at, value)), columns, 1, cells));
const collectionStated = (value: number) => () =>
  ended(() => {
    const cell = stating(collectionOf(TYPE.integer, [int(1)]), 1, value);
    return cells(new ByteReader(cell), { code: TYPE.integer, collection: "SET", charset: 5 }, { left: 1_000_000 });
  });

/** A page of `rows` rows with one collection of `elements` NULLs each: 4 bytes an element. */
function collections(rows: number, elements: number): string {
  const cell = Buffer.concat([Buffer.of(TYPE.integer), int(elements), Buffer.alloc(elements * 4, 0xff)]);
  const many = Array.from({ length: rows }, () => [cell]);
  const set = decodePrepared(1, bodyOf(prepared(21, [{ name: "A", type: TYPE.integer, collection: COLLECTION.set }])));
  const page = decodePage(bodyOf(fetched(many, 1)), set.columns, 1, cells);
  const values = page.rows.map(([value]) => value);
  return `${values.filter(Array.isArray).length} read, ${values.filter((each) => typeof each === "string").length} told`;
}

const cases: Readonly<Record<string, () => Promise<string>>> = {
  "4 GiB stated": () => answered([headerOf(0xffffffff), Buffer.alloc(1_024)]),
  "one byte past the bound": () => answered([headerOf(ANSWER_MAX_BYTES + 1)]),
  "no byte stated": () => answered([headerOf(0)]),
  "32 MiB in pieces of 1 KiB": () =>
    answered(inPieces(Buffer.concat([headerOf(ANSWER_MAX_BYTES), Buffer.alloc(ANSWER_MAX_BYTES)]), 1_024)),
  "12 MiB in pieces of one byte": () => ended(() => inSingleBytes(12 * 1024 * 1024)),
  "2^31 columns": columnsStated(COLUMNS_AT, 0x7fffffff),
  "2 columns where one is": columnsStated(COLUMNS_AT, 2),
  "columns below 0": columnsStated(COLUMNS_AT, -1),
  "a name of 2 GiB": columnsStated(LABEL_AT, 0x7fffffff),
  "a name below 0": columnsStated(LABEL_AT, -1),
  "2^31 rows": rowsStated(ROWS_AT, 0x7fffffff),
  "rows below 0": rowsStated(ROWS_AT, -1),
  "a cell of 2 GiB": rowsStated(CELL_AT, 0x7fffffff),
  "a cell below -1": rowsStated(CELL_AT, -2),
  "2^31 statements": () =>
    ended(() =>
      decodeExecuted(0, bodyOf(stating(executed({ type: 20, total: 1 }), RESULTS_AT, 0x7fffffff)), undefined, cells),
    ),
  "a collection of 2^31 elements": collectionStated(0x7fffffff),
  "a collection below 0": collectionStated(-1),
  "an element of 2 GiB": () =>
    ended(() => {
      const cell = Buffer.concat([Buffer.of(TYPE.varchar), int(1), int(0x7fffffff), Buffer.alloc(8)]);
      return cells(new ByteReader(cell), { code: TYPE.varchar, collection: "SET", charset: 5 }, { left: 10 });
    }),
  "rows without columns": () => ended(() => decodePage(bodyOf(fetched([[]], 1)), [], 1, cells)),
  "120 collections of 65,536": () => ended(() => collections(120, 65_536)),
  "one collection of 250,001": () => ended(() => collections(1, 250_001)),
};

const forms = secretForms(["pass-of-alice"]);
let slowest = 0;
/** What a refusal of `bytes` bytes made of `part` is told as, without its number. */
function told(part: string, bytes: number): string {
  const words = Buffer.from(part.repeat(Math.floor(bytes / Buffer.byteLength(part))));
  const started = performance.now();
  const { message } = serverFailure({ code: -493, words }, { forms, charset });
  slowest = Math.max(slowest, performance.now() - started);
  return `${message.slice(0, 40)} ${message.length > 4_100 ? "long" : "bounded"}`;
}
const PARTS = ["\\", "\\u005c", "\\\\u005c\\n", "\\\\\u0131", "\\\u0001", "\n", " ", "In line 1, column ", "%25"];

const outcomes: Record<string, string> = {};
// oxlint-disable-next-line no-await-in-loop -- one case after another, so each has the memory to itself.
for (const [name, run] of Object.entries(cases)) outcomes[name] = await run();
const refusals = PARTS.map((part) => {
  const [long, short] = [told(part, 24 * 1024 * 1024), told(part, SERVER_TEXT_READ_BYTES)];
  return [long, short.endsWith("bounded")];
});
console.log(JSON.stringify({ outcomes, refusals, slowest }));
