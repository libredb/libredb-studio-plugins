/**
 * The bytes a CUBRID broker's process sends and reads, written for the tests from the protocol and apart from
 * `src/codec.ts`, so that a mistake there is not made again here.
 */

export const TYPE = Object.freeze({
  none: 0,
  char: 1,
  varchar: 2,
  nchar: 3,
  bit: 5,
  bitVarying: 6,
  numeric: 7,
  integer: 8,
  smallint: 9,
  monetary: 10,
  float: 11,
  double: 12,
  date: 13,
  time: 14,
  timestamp: 15,
  object: 19,
  bigint: 21,
  datetime: 22,
  blob: 23,
  clob: 24,
  enum: 25,
  datetimetz: 31,
  json: 34,
});

export const COLLECTION = Object.freeze({ set: 0x20, multiset: 0x40, list: 0x60 });
export const CHARSET = Object.freeze({ iso: 3, euckr: 4, utf8: 5 });

export const int = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
export const short = (...values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 2);
  for (const [index, value] of values.entries()) bytes.writeInt16BE(value, index * 2);
  return bytes;
};
export const long = (value: bigint | number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(value));
  return bytes;
};
export const double = (value: number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return bytes;
};
export const float = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatBE(value);
  return bytes;
};
/** A text with the NUL the server ends one with. */
export const text = (value: string | Buffer): Buffer => Buffer.concat([Buffer.from(value as string), Buffer.of(0)]);
/** Bytes behind their length, or the length of NULL. */
export const sized = (bytes: Buffer | null): Buffer =>
  bytes === null ? int(-1) : Buffer.concat([int(bytes.length), bytes]);

export interface WireColumn {
  readonly name: string | Buffer;
  readonly type: number;
  readonly collection?: number;
  readonly charset?: number;
  readonly precision?: number;
  readonly scale?: number;
}

/** The type of a value as the server writes it now: a byte of flags, then its number. */
const typeOf = ({ type, collection = 0, charset = CHARSET.utf8 }: Omit<WireColumn, "name">): Buffer =>
  Buffer.of(0x80 | collection | charset, type);

const columnOf = (column: WireColumn): Buffer =>
  Buffer.concat([
    typeOf(column),
    short(column.scale ?? 0),
    int(column.precision ?? 0),
    sized(text(column.name)),
    sized(text("")),
    sized(text("")),
    Buffer.of(0),
    sized(text("")),
    Buffer.alloc(7),
  ]);

export const columnsOf = (columns: readonly WireColumn[]): Buffer =>
  Buffer.concat([int(columns.length), ...columns.map(columnOf)]);

/** What PREPARE answers. */
export function prepared(type: number, columns: readonly WireColumn[] = [], handle = 1): Buffer {
  return Buffer.concat([int(handle), int(-1), Buffer.of(type), int(0), Buffer.of(0), columnsOf(columns)]);
}

/** The cell of a value: null, a text, a number for INTEGER, or the bytes themselves. */
export type WireCell = null | string | number | Buffer;
export const cellOf = (cell: WireCell): Buffer => {
  if (cell === null) return int(-1);
  if (typeof cell === "number") return sized(int(cell));
  return sized(typeof cell === "string" ? text(cell) : cell);
};

/** The rows of a page, the first of them the result's row `from`. */
export function rowsOf(rows: readonly (readonly WireCell[])[], from = 1, last = false): Buffer {
  const body = rows.map((row, index) => Buffer.concat([int(from + index), Buffer.alloc(8), ...row.map(cellOf)]));
  return Buffer.concat([int(rows.length), ...body, Buffer.of(last ? 1 : 0)]);
}

/** What FETCH answers. */
export const fetched = (rows: readonly (readonly WireCell[])[], from: number, last = false): Buffer =>
  Buffer.concat([int(0), rowsOf(rows, from, last)]);

export interface WireExecuted {
  readonly type: number;
  readonly total: number;
  readonly page?: Buffer;
  /** Whether more text stands behind the statement that ran. */
  readonly more?: boolean;
}

/** What EXECUTE answers. */
export function executed({ type, total, page, more = false }: WireExecuted): Buffer {
  return Buffer.concat([
    int(total),
    Buffer.of(0),
    int(1),
    Buffer.of(type),
    int(total),
    Buffer.alloc(16),
    Buffer.of(more ? 1 : 0),
    ...(more ? [int(-1), Buffer.of(type), int(0), Buffer.of(0), columnsOf([])] : []),
    int(0),
    ...(page === undefined ? [] : [int(0), page]),
  ]);
}

/** A collection's cell: the type of its elements, their number, and each behind its length. */
export const collectionOf = (type: number, elements: readonly (Buffer | null)[]): Buffer =>
  Buffer.concat([Buffer.of(type), int(elements.length), ...elements.map(sized)]);

/** The number a value of BLOB or CLOB carries in itself, which is not the number of its column's type. */
const LOCATOR_CODES: Readonly<Record<number, number>> = { [TYPE.blob]: 33, [TYPE.clob]: 34 };

/** The cell of a large object: what it is, its size, and where the server keeps it. */
export const locatorOf = (type: number, bytes: number, place = "file:ces_temp/x"): Buffer =>
  Buffer.concat([int(LOCATOR_CODES[type] ?? type), long(bytes), sized(text(place))]);

export interface WireError {
  readonly code: number;
  readonly message: string | Buffer;
  /** -1 for the broker's process, -2 for the database. */
  readonly from?: number;
}

export const errorOf = ({ code, message, from = -2 }: WireError): Buffer =>
  Buffer.concat([int(from), int(code), text(message)]);

/** An answer behind its header. */
export const answerOf = (body: Buffer, state = Buffer.from([0, 0xff, 0xff, 0xff])): Buffer =>
  Buffer.concat([int(body.length), state, body]);

/** A request as the server reads it. */
export interface ReceivedRequest {
  readonly fn: number;
  readonly args: readonly Buffer[];
  readonly state: Buffer;
  /** The text of a PREPARE, in UTF-8. */
  readonly text: string;
}

/** The first request in `bytes` and what follows it, or undefined while it is not there whole. */
export function readRequest(bytes: Buffer): { readonly request: ReceivedRequest; readonly rest: Buffer } | undefined {
  if (bytes.length < 8) return undefined;
  const end = 8 + bytes.readInt32BE();
  if (bytes.length < end) return undefined;
  const args: Buffer[] = [];
  for (let at = 9; at < end;) {
    const length = bytes.readInt32BE(at);
    args.push(Buffer.from(bytes.subarray(at + 4, at + 4 + length)));
    at += 4 + length;
  }
  const fn = bytes[8] as number;
  const [first = Buffer.alloc(0)] = args;
  const state = Buffer.from(bytes.subarray(4, 8));
  return {
    request: { fn, args, state, text: fn === 2 ? first.subarray(0, -1).toString("utf8") : "" },
    rest: bytes.subarray(end),
  };
}

/** The bodies of the answers to a text: to PREPARE, to EXECUTE, and to each FETCH, or to the question and each FETCH. */
export type Answers = Record<string, string[]>;

/** The text a request asks with: a statement, or the table whose foreign keys are asked for. */
export function askedWith({ fn, args, text }: ReceivedRequest): string | undefined {
  if (fn === 2) return text;
  return fn === 9 ? `foreign keys of ${args[1]?.subarray(0, -1).toString("utf8")}` : undefined;
}
