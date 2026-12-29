/**
 * The packets of SAP's SQL Command Network Protocol, every number little endian: a packet of one segment, a segment of
 * parts, a part of a kind, a count of arguments and its bytes. Every length the server states is held to the bytes that
 * are there before anything is read by it, and no memory is taken for a count the server states.
 */
import { MalformedError } from "./errors";

export const PACKET_HEADER_BYTES = 32;
const SEGMENT_HEADER_BYTES = 24;
const PART_HEADER_BYTES = 16;
const PART_ALIGNMENT = 8;
/** The room a request says its packet has. */
const PACKET_ROOM = 1024 * 1024;

/** The most parts of one answer. */
export const MAX_PARTS = 1_024;

export const MESSAGE = Object.freeze({
  execute: 2,
  prepare: 3,
  executePrepared: 13,
  readLob: 16,
  authenticate: 65,
  connect: 66,
  commit: 67,
  rollback: 68,
  closeCursor: 69,
  dropStatement: 70,
  fetch: 71,
  disconnect: 77,
  databaseInfo: 82,
});

export const PART = Object.freeze({
  command: 3,
  rows: 5,
  error: 6,
  statementId: 10,
  rowsAffected: 12,
  cursor: 13,
  lobRequest: 17,
  lobData: 18,
  clientContext: 29,
  parameters: 32,
  authentication: 33,
  clientId: 35,
  connectOptions: 42,
  fetchSize: 45,
  parameterTypes: 47,
  columns: 48,
  transactionFlags: 64,
  databaseInfo: 67,
});

/** The functions whose answer counts the rows they changed. */
export const FUNCTION = Object.freeze({ insert: 2, update: 3, delete: 4 });

/** What an answer's rows part says of its cursor. */
export const ROWS = Object.freeze({ last: 1, closed: 16 });

/** Holds a cursor open over a commit and a rollback. */
export const HOLD_CURSORS = 8;

const SEGMENT_KIND = Object.freeze({ request: 1, reply: 2, error: 5 });
const COMPRESSED = 2;

export interface RequestPart {
  readonly kind: number;
  readonly count: number;
  readonly body: Buffer;
}

export interface Request {
  readonly type: number;
  readonly parts: readonly RequestPart[];
  /** Whether the server commits by itself after it; true where it is left out. */
  readonly commits?: boolean;
  readonly options?: number;
}

export interface AnswerPart {
  readonly kind: number;
  readonly attributes: number;
  readonly count: number;
  readonly body: Buffer;
}

export interface Answer {
  readonly failed: boolean;
  readonly sessionId: bigint;
  /** What the statement did, by `FUNCTION`. */
  readonly functionCode: number;
  readonly parts: readonly AnswerPart[];
}

const paddingOf = (length: number): number => (PART_ALIGNMENT - (length % PART_ALIGNMENT)) % PART_ALIGNMENT;

/** A request as its one packet. */
export function encodeRequest(request: Request, sessionId: bigint, packetNumber: number): Buffer {
  const { type, parts, commits = true, options = 0 } = request;
  let length = SEGMENT_HEADER_BYTES;
  for (const { body } of parts) length += PART_HEADER_BYTES + body.length + paddingOf(body.length);
  const packet = Buffer.alloc(PACKET_HEADER_BYTES + length);
  packet.writeBigInt64LE(sessionId, 0);
  packet.writeInt32LE(packetNumber, 8);
  packet.writeUInt32LE(length, 12);
  packet.writeUInt32LE(Math.max(length, PACKET_ROOM - PACKET_HEADER_BYTES), 16);
  packet.writeInt16LE(1, 20);
  packet.writeInt32LE(length, 32);
  packet.writeInt16LE(parts.length, 40);
  packet.writeInt16LE(1, 42);
  packet[44] = SEGMENT_KIND.request;
  packet[45] = type;
  packet[46] = commits ? 1 : 0;
  packet[47] = options;
  let at = PACKET_HEADER_BYTES + SEGMENT_HEADER_BYTES;
  for (const { kind, count, body } of parts) {
    packet[at] = kind;
    packet.writeInt16LE(count, at + 2);
    packet.writeInt32LE(body.length, at + 8);
    packet.writeInt32LE(PACKET_ROOM, at + 12);
    body.copy(packet, at + PART_HEADER_BYTES);
    at += PART_HEADER_BYTES + body.length + paddingOf(body.length);
  }
  return packet;
}

/** How many bytes follow the header `header` starts with. */
export function restOfPacket(header: Buffer): number {
  return header.readUInt32LE(12);
}

/** The answer a whole packet holds. @throws {MalformedError} */
export function decodeAnswer(packet: Buffer): Answer {
  const header = new ByteReader(packet);
  const sessionId = header.i64();
  header.skip(12);
  const segments = header.i16();
  const compressed = (header.u8() & COMPRESSED) !== 0;
  if (segments !== 1 || compressed) throw new MalformedError();
  header.skip(PACKET_HEADER_BYTES - header.done);
  // The one segment is the rest of the packet. The length it states leaves out a large last part.
  const segment = new ByteReader(packet.subarray(PACKET_HEADER_BYTES));
  segment.skip(8);
  const count = segment.i16();
  segment.skip(2);
  const kind = segment.u8();
  if (count < 0 || count > MAX_PARTS || (kind !== SEGMENT_KIND.reply && kind !== SEGMENT_KIND.error)) {
    throw new MalformedError();
  }
  segment.skip(1);
  const functionCode = segment.i16();
  segment.skip(SEGMENT_HEADER_BYTES - segment.done);
  const parts: AnswerPart[] = [];
  for (let index = 0; index < count; index++) parts.push(readPart(segment));
  if (segment.left > 0) throw new MalformedError();
  return { failed: kind === SEGMENT_KIND.error, sessionId, functionCode, parts };
}

function readPart(segment: ByteReader): AnswerPart {
  const kind = segment.u8();
  const attributes = segment.u8();
  const small = segment.i16();
  const large = segment.i32();
  const count = small === -1 ? large : small;
  const length = segment.i32();
  segment.skip(4);
  const body = segment.take(length);
  if (count < 0 || (count > length && length > 0)) throw new MalformedError();
  // The server does not always send the padding behind the last part.
  segment.skip(Math.min(paddingOf(length), segment.left));
  return { kind, attributes, count, body };
}

/** The first part of `kind` in `answer`. */
export function partOf(answer: Answer, kind: number): AnswerPart | undefined {
  return answer.parts.find((part) => part.kind === kind);
}

/** The first part of `kind`, which the answer has to have. */
export function neededPart(answer: Answer, kind: number): AnswerPart {
  const part = partOf(answer, kind);
  if (part === undefined) throw new MalformedError();
  return part;
}

/** The length of NULL in a row. */
const NULL_LENGTH = 255;
/** A length up to this one is its own byte; two and four bytes of length stand behind the next two. */
const MAX_SHORT_LENGTH = 245;
const LENGTH_IN_2 = 246;
const LENGTH_IN_4 = 247;
const MAX_I16 = 32_767;

/** Reads bytes from the start to the end. @throws {MalformedError} From every call that asks for more than is there. */
export class ByteReader {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  /** How many bytes are read. */
  get done(): number {
    return this.at;
  }

  get left(): number {
    return this.bytes.length - this.at;
  }

  /** Where `length` bytes start that are now read. */
  private claim(length: number): number {
    const from = this.at;
    if (length < 0 || from + length > this.bytes.length) throw new MalformedError();
    this.at = from + length;
    return from;
  }

  skip(length: number): void {
    this.claim(length);
  }

  take(length: number): Buffer {
    const from = this.claim(length);
    return this.bytes.subarray(from, from + length);
  }

  u8(): number {
    return this.bytes[this.claim(1)] as number;
  }

  i16(): number {
    return this.bytes.readInt16LE(this.claim(2));
  }

  i32(): number {
    return this.bytes.readInt32LE(this.claim(4));
  }

  i64(): bigint {
    return this.bytes.readBigInt64LE(this.claim(8));
  }

  f32(): number {
    return this.bytes.readFloatLE(this.claim(4));
  }

  f64(): number {
    return this.bytes.readDoubleLE(this.claim(8));
  }

  /** The bytes behind a length, or null where the length says NULL. */
  field(): Buffer | null {
    const first = this.u8();
    if (first <= MAX_SHORT_LENGTH) return this.take(first);
    if (first === LENGTH_IN_2) return this.take(this.i16());
    if (first === LENGTH_IN_4) return this.take(this.i32());
    if (first === NULL_LENGTH) return null;
    throw new MalformedError();
  }
}

/** `bytes` behind their length. */
export function encodeField(bytes: Buffer): Buffer {
  const { length } = bytes;
  if (length <= MAX_SHORT_LENGTH) return Buffer.concat([Buffer.from([length]), bytes]);
  const head = Buffer.alloc(length <= MAX_I16 ? 3 : 5);
  if (length <= MAX_I16) {
    head[0] = LENGTH_IN_2;
    head.writeInt16LE(length, 1);
  } else {
    head[0] = LENGTH_IN_4;
    head.writeInt32LE(length, 1);
  }
  return Buffer.concat([head, bytes]);
}

/** A list of fields, as the sign-in's parts hold them. */
export function encodeFields(fields: readonly (Buffer | string)[]): Buffer {
  const count = Buffer.alloc(2);
  count.writeInt16LE(fields.length);
  return Buffer.concat([count, ...fields.map((field) => encodeField(Buffer.from(field as string)))]);
}

export function decodeFields(bytes: Buffer): readonly Buffer[] {
  const reader = new ByteReader(bytes);
  const count = reader.i16();
  const fields: Buffer[] = [];
  for (let index = 0; index < count; index++) {
    const field = reader.field();
    if (field === null) throw new MalformedError();
    fields.push(field);
  }
  return fields;
}

const OPTION_TYPE = Object.freeze({ int: 3, bigint: 4, double: 7, boolean: 28, string: 29, nstring: 30, bytes: 33 });

export type OptionValue = number | bigint | boolean | string;

/** A part of options: a number is sent as an INTEGER. */
export function optionsPart(kind: number, options: Readonly<Record<number, number | boolean | string>>): RequestPart {
  const entries = Object.entries(options);
  const body = entries.map(([id, value]) => {
    if (typeof value === "boolean") return Buffer.from([Number(id), OPTION_TYPE.boolean, value ? 1 : 0]);
    const text = typeof value === "string" ? Buffer.from(value, "utf8") : undefined;
    const head = Buffer.alloc(text === undefined ? 6 : 4);
    head[0] = Number(id);
    head[1] = text === undefined ? OPTION_TYPE.int : OPTION_TYPE.string;
    if (text === undefined) head.writeInt32LE(value as number, 2);
    else head.writeInt16LE(text.length, 2);
    return text === undefined ? head : Buffer.concat([head, text]);
  });
  return { kind, count: entries.length, body: Buffer.concat(body) };
}

/** The options of a part by their number. An option of bytes is left out, since the package reads none. */
export function decodeOptions({ count, body }: AnswerPart): ReadonlyMap<number, OptionValue> {
  const reader = new ByteReader(body);
  const options = new Map<number, OptionValue>();
  for (let index = 0; index < count; index++) {
    const id = reader.u8();
    const value = optionValue(reader);
    if (value !== undefined) options.set(id, value);
  }
  return options;
}

function optionValue(reader: ByteReader): OptionValue | undefined {
  switch (reader.u8()) {
    case OPTION_TYPE.int:
      return reader.i32();
    case OPTION_TYPE.bigint:
      return reader.i64();
    case OPTION_TYPE.double:
      return reader.f64();
    case OPTION_TYPE.boolean:
      return reader.u8() !== 0;
    case OPTION_TYPE.string:
    case OPTION_TYPE.nstring:
      return reader.take(reader.i16()).toString("utf8");
    case OPTION_TYPE.bytes:
      reader.skip(reader.i16());
      return undefined;
    default:
      throw new MalformedError();
  }
}
