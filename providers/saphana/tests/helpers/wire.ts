/**
 * SAP HANA's packets written and read by the tests' own hand, apart from `src/codec.ts`, so a mistake there is not
 * repeated here.
 */

/** A part of an answer. */
export interface WirePart {
  readonly kind: number;
  readonly count: number;
  readonly body: Buffer;
  readonly attributes?: number;
}

/** A request as the server reads it. */
export interface ReceivedRequest {
  readonly type: number;
  readonly commits: boolean;
  readonly options: number;
  readonly parts: readonly WirePart[];
  /** The text of a statement that is run or prepared, else empty. */
  readonly text: string;
  /** Which of the server's connections it came on, counted from 1. */
  readonly connection: number;
}

export const ints = (...values: readonly number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  for (const [index, value] of values.entries()) bytes.writeInt32LE(value, index * 4);
  return bytes;
};
export const short = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16LE(value);
  return bytes;
};
export const long = (value: bigint | number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(BigInt(value));
  return bytes;
};

export interface WirePacket {
  readonly parts: readonly WirePart[];
  readonly failed?: boolean;
  readonly functionCode?: number;
  readonly sessionId?: number;
}

export function packetOf({ parts, failed = false, functionCode = 0, sessionId = 77 }: WirePacket): Buffer {
  const written = parts.map(({ kind, count, body, attributes = 0 }) => {
    const small = count > 32_767;
    const head = [Buffer.of(kind, attributes), short(small ? -1 : count), ints(small ? count : 0, body.length, 0)];
    return Buffer.concat([...head, body, Buffer.alloc((8 - (body.length % 8)) % 8)]);
  });
  const segment = Buffer.concat(written);
  const length = 24 + segment.length;
  const head = [long(sessionId), ints(0, length, 1_000_000), short(1), Buffer.alloc(10)];
  const own = [ints(length, 0), short(parts.length), short(1), Buffer.of(failed ? 5 : 2, 0), short(functionCode)];
  return Buffer.concat([...head, ...own, Buffer.alloc(8), segment]);
}

export function readRequest(packet: Buffer, connection: number): ReceivedRequest {
  const parts: WirePart[] = [];
  let at = 56;
  for (let left = packet.readInt16LE(40); left > 0; left--) {
    const length = packet.readInt32LE(at + 8);
    const body = packet.subarray(at + 16, at + 16 + length);
    parts.push({ kind: packet[at] as number, count: packet.readInt16LE(at + 2), body });
    at += 16 + length + ((8 - (length % 8)) % 8);
  }
  if (at !== packet.length) throw new Error(`the request has ${packet.length} bytes and its parts end at ${at}`);
  return {
    type: packet[45] as number,
    commits: packet[46] === 1,
    options: packet[47] as number,
    parts,
    text: parts.find(({ kind }) => kind === 3)?.body.toString("utf8") ?? "",
    connection,
  };
}

/** A length and the bytes behind it. */
export function sized(bytes: Buffer | string): Buffer {
  const body = Buffer.from(bytes as string);
  if (body.length <= 245) return Buffer.concat([Buffer.of(body.length), body]);
  if (body.length <= 32_767) return Buffer.concat([Buffer.of(246), short(body.length), body]);
  return Buffer.concat([Buffer.of(247), ints(body.length), body]);
}

export const fieldList = (...fields: readonly (Buffer | string)[]): Buffer =>
  Buffer.concat([short(fields.length), ...fields.map(sized)]);

export type WireOption = number | boolean | string;

export function optionsOf(kind: number, options: Readonly<Record<number, WireOption>>): WirePart {
  const entries = Object.entries(options).map(([id, value]) => {
    if (typeof value === "boolean") return Buffer.of(Number(id), 28, value ? 1 : 0);
    if (typeof value === "number") return Buffer.concat([Buffer.of(Number(id), 3), ints(value)]);
    return Buffer.concat([Buffer.of(Number(id), 29), short(Buffer.byteLength(value)), Buffer.from(value)]);
  });
  return { kind, count: entries.length, body: Buffer.concat(entries) };
}

/** What the server says of the transaction, by the number of each flag. */
export const flags = (values: Readonly<Record<number, boolean>>): WirePart => optionsOf(64, values);

export const affected = (...rows: readonly number[]): WirePart => ({
  kind: 12,
  count: rows.length,
  body: ints(...rows),
});

export interface WireError {
  readonly code: number;
  readonly message: string | Buffer;
  readonly position?: number;
  readonly level?: number;
  readonly sqlState?: string;
}

export function errorPart({ code, message, position = 0, level = 1, sqlState = "HY000" }: WireError): WirePart {
  const words = Buffer.from(message as string);
  const body = Buffer.concat([ints(code, position, words.length), Buffer.of(level), Buffer.from(sqlState), words]);
  return { kind: 6, count: 1, body };
}

/** The type codes the tests write columns with. */
export const TYPE = Object.freeze({
  int: 3,
  bigint: 4,
  nvarchar: 11,
  clob: 25,
  nclob: 26,
  blob: 27,
  text: 51,
  fixed8: 81,
});

export interface WireColumn {
  readonly name: string;
  readonly type: number;
  readonly length?: number;
  readonly scale?: number;
}

export function columnsPart(columns: readonly WireColumn[]): WirePart {
  const names: Buffer[] = [];
  let offset = 0;
  const facts = columns.map(({ name, type, length = 10, scale = 0 }) => {
    const written = Buffer.concat([Buffer.of(Buffer.byteLength(name)), Buffer.from(name)]);
    const fact = [Buffer.of(2, type), short(scale), short(length), short(0), ints(-1, -1, -1, offset)];
    names.push(written);
    offset += written.length;
    return Buffer.concat(fact);
  });
  return { kind: 48, count: columns.length, body: Buffer.concat([...facts, ...names]) };
}

/** A cell of a large object: its counts, and the bytes that come with the row. */
export interface WireLong {
  readonly characters: number;
  readonly bytes: number;
  readonly locator: number;
  readonly first: Buffer;
}

export type WireCell = number | bigint | string | Buffer | null | WireLong;

function cell(value: WireCell, type: number): Buffer {
  switch (type) {
    case TYPE.int:
      return value === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), ints(Number(value))]);
    case TYPE.bigint:
      return value === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), long(value as bigint)]);
    case TYPE.clob:
    case TYPE.nclob:
    case TYPE.blob:
    case TYPE.text: {
      if (value === null) return Buffer.of(0, 1);
      const { characters, bytes, locator, first } = value as WireLong;
      const options = first.length === bytes ? 6 : 2;
      const head = [Buffer.of(0, options, 0, 0), long(characters), long(bytes), long(locator), ints(first.length)];
      return Buffer.concat([...head, first]);
    }
    default:
      // Bytes stand as they are, for a type the tests write by hand.
      if (Buffer.isBuffer(value)) return value;
      return value === null ? Buffer.of(255) : sized(String(value));
  }
}

export type WireRow = readonly WireCell[];

export interface RowsState {
  /** Whether the rows are the cursor's last, and whether the server closed it. */
  readonly last?: boolean;
  readonly closed?: boolean;
}

export function rowsPart(
  columns: readonly WireColumn[],
  rows: readonly WireRow[],
  { last = true, closed = last }: RowsState = {},
): WirePart {
  const cells = rows.flatMap((row) => row.map((value, index) => cell(value, (columns[index] as WireColumn).type)));
  return { kind: 5, count: rows.length, body: Buffer.concat(cells), attributes: (last ? 1 : 0) | (closed ? 16 : 0) };
}

/** The parts of one result set. */
export function resultSet(
  columns: readonly WireColumn[],
  rows: readonly WireRow[],
  { cursor = 1, ...state }: RowsState & { readonly cursor?: number } = {},
): readonly WirePart[] {
  return [columnsPart(columns), { kind: 13, count: 1, body: long(cursor) }, rowsPart(columns, rows, state)];
}

const text = (name: string): WireColumn => ({ name, type: TYPE.nvarchar, length: 256 });

/** A result set of texts and whole numbers, its columns read from its rows. */
export function table(rows: readonly (readonly (string | number | null)[])[], width = rows[0]?.length ?? 1) {
  const columns = Array.from({ length: width }, (_, index) =>
    rows.some((row) => typeof row[index] === "number") ? { name: `C${index}`, type: TYPE.bigint } : text(`C${index}`),
  );
  return resultSet(columns, rows);
}
