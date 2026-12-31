/** The server's side of the wire: Thrift's binary protocol both ways, the replies of its calls, and its blocks. */

const T = { bool: 2, i32: 8, i64: 10, string: 11, struct: 12, map: 13, list: 15 } as const;

/** A value as it is written: a member is left out where its value is undefined. */
export type Wire =
  | { readonly bool: boolean }
  | { readonly i32: number }
  | { readonly i64: bigint | number }
  | { readonly string: string | Uint8Array }
  | { readonly struct: Fields }
  | { readonly strings: readonly (string | Uint8Array)[] }
  | { readonly numbers: readonly number[] }
  | { readonly map: Readonly<Record<string, string | number>> };
export type Fields = Readonly<Record<number, Wire | undefined>>;

const byte = (value: number): Buffer => Buffer.from([value]);
const int = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
const long = (value: bigint | number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(value));
  return bytes;
};
const text = (value: string | Uint8Array): Buffer => {
  const bytes = Buffer.from(value as string);
  return Buffer.concat([int(bytes.length), bytes]);
};

/** A value with the number of its type. */
function valueOf(value: Wire): readonly [type: number, bytes: Buffer] {
  if ("bool" in value) return [T.bool, byte(value.bool ? 1 : 0)];
  if ("i32" in value) return [T.i32, int(value.i32)];
  if ("i64" in value) return [T.i64, long(value.i64)];
  if ("string" in value) return [T.string, text(value.string)];
  if ("struct" in value) return [T.struct, fieldsOf(value.struct)];
  if ("strings" in value) {
    return [T.list, Buffer.concat([byte(T.string), int(value.strings.length), ...value.strings.map(text)])];
  }
  if ("numbers" in value) {
    return [T.list, Buffer.concat([byte(T.i32), int(value.numbers.length), ...value.numbers.map(int)])];
  }
  const entries = Object.entries(value.map);
  const isText = entries.every(([, each]) => typeof each === "string");
  return [
    T.map,
    Buffer.concat([
      byte(T.string),
      byte(isText ? T.string : T.i32),
      int(entries.length),
      ...entries.flatMap(([key, each]) => [text(key), typeof each === "string" ? text(each) : int(each)]),
    ]),
  ];
}

export function fieldsOf(fields: Fields): Buffer {
  const parts: Buffer[] = [];
  for (const [id, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const [type, bytes] = valueOf(value);
    parts.push(byte(type), int(Number(id)).subarray(2), bytes);
  }
  return Buffer.concat([...parts, byte(0)]);
}

const REPLY = 2;
const EXCEPTION = 3;

function message(kind: number, name: string, sequence: number, fields: Fields): Buffer {
  return Buffer.concat([Buffer.from([0x80, 0x01, 0, kind]), text(name), int(sequence), fieldsOf(fields)]);
}

/** The body of the reply to a call, without the length in front of it. */
export const reply = (name: string, sequence: number, fields: Fields): Buffer => message(REPLY, name, sequence, fields);

export const exception = (name: string, sequence: number, words: string, number: number): Buffer =>
  message(EXCEPTION, name, sequence, { 1: { string: words }, 2: { i32: number } });

/** `body` as the reply to the call of number `sequence`. */
export function renumbered(body: Buffer, sequence: number): Buffer {
  const copy = Buffer.from(body);
  copy.writeInt32BE(sequence, 8 + copy.readInt32BE(4));
  return copy;
}

export const framed = (body: Buffer): Buffer => Buffer.concat([int(body.length), body]);

export type Read = boolean | number | bigint | Buffer | ReadFields | readonly Read[] | ReadonlyMap<string, Read>;
export interface ReadFields {
  readonly [id: number]: Read;
}
export interface Call {
  readonly name: string;
  readonly sequence: number;
  readonly args: ReadFields;
}

/** Reads a call, or a reply, of any fields. */
export function readMessage(body: Buffer): Call {
  let at = 4;
  const number = (): number => {
    at += 4;
    return body.readInt32BE(at - 4);
  };
  const bytes = (): Buffer => {
    const length = number();
    at += length;
    return body.subarray(at - length, at);
  };
  const value = (type: number): Read => {
    if (type === T.bool) return body[at++] === 1;
    if (type === T.i32) return number();
    if (type === T.string) return bytes();
    if (type === T.struct) return fields();
    if (type === T.i64) {
      at += 8;
      return body.readBigInt64BE(at - 8);
    }
    if (type === T.list) {
      const element = body[at++]!;
      return Array.from({ length: number() }, () => value(element));
    }
    if (type !== T.map) throw new Error(`type ${type} at ${at}`);
    const [key, each] = [body[at++]!, body[at++]!];
    return new Map(Array.from({ length: number() }, () => [String(value(key)), value(each)]));
  };
  const fields = (): ReadFields => {
    const read: Record<number, Read> = {};
    for (let type = body[at++]!; type !== 0; type = body[at++]!) {
      at += 2;
      read[body.readInt16BE(at - 2)] = value(type);
    }
    return read;
  };
  const name = String(bytes());
  const sequence = number();
  return { name, sequence, args: fields() };
}

export interface FakeColumn {
  readonly name: string;
  /** The server's word for the type. */
  readonly type: string;
}

const TYPE_BYTES: Readonly<Record<string, number>> = {
  BOOLEAN: 0,
  INT32: 1,
  INT64: 2,
  FLOAT: 3,
  DOUBLE: 4,
  TEXT: 5,
  TIMESTAMP: 8,
  DATE: 9,
  BLOB: 10,
  STRING: 11,
  OBJECT: 12,
};
const ENCODINGS: Readonly<Record<string, number>> = {
  BOOLEAN: 0,
  INT32: 1,
  FLOAT: 1,
  DATE: 1,
  INT64: 2,
  DOUBLE: 2,
  TIMESTAMP: 2,
};

function bitmap(set: readonly boolean[]): Buffer {
  const bits = Buffer.alloc(Math.ceil(set.length / 8));
  for (const [at, isSet] of set.entries()) if (isSet) bits[at >> 3]! |= 0x80 >> (at & 7);
  return bits;
}

function cellBytes(type: string, cell: unknown): Buffer {
  const bytes = Buffer.alloc(ENCODINGS[type] === 2 ? 8 : 4);
  if (type === "FLOAT") bytes.writeFloatBE(cell as number);
  else if (type === "DOUBLE") bytes.writeDoubleBE(cell as number);
  else if (ENCODINGS[type] === 1) bytes.writeInt32BE(cell as number);
  else if (ENCODINGS[type] === 2) bytes.writeBigInt64BE(BigInt(cell as number));
  else return text(cell as string);
  return bytes;
}

/** One column of a block; a `repeated` one states its first cell for all rows. */
function columnBytes(type: string, cells: readonly unknown[], repeated: boolean): Buffer {
  if (repeated) return Buffer.concat([byte(ENCODINGS[type] ?? 3), columnBytes(type, cells.slice(0, 1), false)]);
  const isNull = cells.map((cell) => cell === null);
  const nulls = isNull.includes(true) ? [byte(1), bitmap(isNull)] : [byte(0)];
  const values =
    ENCODINGS[type] === 0
      ? [bitmap(cells.map((cell) => cell === true))]
      : cells.filter((cell) => cell !== null).map((cell) => cellBytes(type, cell));
  return Buffer.concat([...nulls, ...values]);
}

/** A column that states its values once, and for each row the place of its own. */
function listedBytes(type: string, cells: readonly unknown[]): Buffer {
  const values = [...new Set(cells)];
  const places = new Map(values.map((value, at) => [value, at]));
  return Buffer.concat([
    byte(ENCODINGS[type] ?? 3),
    int(values.length),
    columnBytes(type, values, false),
    int(cells.length),
    ...cells.map((cell) => int(places.get(cell)!)),
  ]);
}

export interface BlockOptions {
  /** The time of each row, 0 for every row where the result shows none. */
  readonly times?: readonly (bigint | number)[];
  /** The columns that state one value for all rows. */
  readonly repeated?: readonly number[];
  /** The columns that state their values once and name them by place. */
  readonly listed?: readonly number[];
}

/** A block of `rows`, null for a cell without a value; a time is its number and a date the number of its digits. */
export function encodeBlock(
  columns: readonly FakeColumn[],
  rows: readonly (readonly unknown[])[],
  { times, repeated = [], listed = [] }: BlockOptions = {},
): Buffer {
  const encodings = columns.map(({ type }, at) =>
    repeated.includes(at) ? 4 : listed.includes(at) ? 5 : (ENCODINGS[type] ?? 3),
  );
  const time = times === undefined ? columnBytes("INT64", [0], true) : columnBytes("INT64", times, false);
  return Buffer.concat([
    int(columns.length),
    Buffer.from(columns.map(({ type }) => TYPE_BYTES[type] ?? 99)),
    int(rows.length),
    Buffer.from([times === undefined ? 4 : 2, ...encodings]),
    time,
    ...columns.map(({ type }, at) => {
      const cells = rows.map((row) => row[at]);
      return listed.includes(at) ? listedBytes(type, cells) : columnBytes(type, cells, repeated.includes(at));
    }),
  ]);
}
