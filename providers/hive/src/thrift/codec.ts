/**
 * Thrift's binary protocol in its strict form, read under bounds. It knows nothing of Hive.
 *
 * A message is a version word with its type, its name, its sequence number and one struct. Nothing a peer states is
 * believed before it is checked: a length or a count is not negative and is no more than the bytes left can hold, a
 * nest is at most `MAX_DEPTH` deep and a struct has at most `MAX_FIELDS` fields, each once. A list and a map are
 * checked where they stand and read only as they are asked for, so a count costs no memory by itself.
 *
 * `MessageScanner` finds the end of a message that has no length in front, in the chunks the socket hands over. It
 * keeps where it stopped, so a message costs one pass however it was cut.
 */
import { MalformedError } from "../errors";

export const TYPE = Object.freeze({
  bool: 2,
  byte: 3,
  double: 4,
  i16: 6,
  i32: 8,
  i64: 10,
  string: 11,
  struct: 12,
  map: 13,
  set: 14,
  list: 15,
});

/** A field to write: its id, its type and its value. A value that is undefined is left out. */
export type Field =
  | readonly [id: number, type: 2, value: boolean | undefined]
  | readonly [id: number, type: 6 | 8, value: number | undefined]
  | readonly [id: number, type: 10, value: bigint | undefined]
  | readonly [id: number, type: 11, value: string | Uint8Array | undefined]
  | readonly [id: number, type: 12, value: readonly Field[] | undefined]
  /** A map of string to string. */
  | readonly [id: number, type: 13, value: Readonly<Record<string, string>> | undefined];

const VERSION = 0x8001;
const CALL = 1;
const REPLY = 2;
const EXCEPTION = 3;

export const MAX_DEPTH = 16;
export const MAX_FIELDS = 256;
/** The longest method name of a message. */
const MAX_NAME_BYTES = 256;

/** The bytes a value takes at the least: of a fixed type, always. */
function leastSize(type: number): number {
  switch (type) {
    case TYPE.bool:
    case TYPE.byte:
    case TYPE.struct:
      return 1;
    case TYPE.i16:
      return 2;
    case TYPE.i32:
    case TYPE.string:
      return 4;
    case TYPE.set:
    case TYPE.list:
      return 5;
    case TYPE.map:
      return 6;
    case TYPE.double:
    case TYPE.i64:
      return 8;
    default:
      throw new MalformedError();
  }
}

/** Whether every value of `type` takes the same number of bytes, `leastSize`. */
function isFixed(type: number): boolean {
  return type < TYPE.string;
}

/** `count` elements of at least `size` bytes, held to the bytes `left`. */
function checkedCount(count: number, size: number, left: number): number {
  if (count < 0 || count > Math.floor(left / size)) throw new MalformedError();
  return count;
}

// Writing

function i16(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16BE(value);
  return bytes;
}

function i32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
}

function writeString(parts: Buffer[], value: string | Uint8Array): void {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  parts.push(i32(bytes.length), bytes);
}

function writeStruct(parts: Buffer[], fields: readonly Field[]): void {
  for (const field of fields) {
    if (field[2] === undefined) continue;
    parts.push(Buffer.of(field[1]), i16(field[0]));
    switch (field[1]) {
      case TYPE.bool:
        parts.push(Buffer.of(field[2] ? 1 : 0));
        break;
      case TYPE.i16:
        parts.push(i16(field[2]));
        break;
      case TYPE.i32:
        parts.push(i32(field[2]));
        break;
      case TYPE.i64: {
        const bytes = Buffer.alloc(8);
        bytes.writeBigInt64BE(field[2]);
        parts.push(bytes);
        break;
      }
      case TYPE.string:
        writeString(parts, field[2]);
        break;
      case TYPE.struct:
        writeStruct(parts, field[2]);
        break;
      case TYPE.map: {
        const entries = Object.entries(field[2]);
        parts.push(Buffer.of(TYPE.string, TYPE.string), i32(entries.length));
        for (const [key, value] of entries) {
          writeString(parts, key);
          writeString(parts, value);
        }
        break;
      }
    }
  }
  parts.push(Buffer.of(0));
}

/** One call: the message of `name` whose struct has `fields`. */
export function encodeCall(name: string, sequence: number, fields: readonly Field[]): Buffer {
  const parts: Buffer[] = [Buffer.of(VERSION >> 8, VERSION & 0xff, 0, CALL)];
  writeString(parts, name);
  parts.push(i32(sequence));
  writeStruct(parts, fields);
  return Buffer.concat(parts);
}

// Reading

export type ThriftValue = boolean | number | bigint | Buffer | ThriftStruct | ThriftList | ThriftMap;

/** A struct's values by field id, each read as the type the caller expects or refused as malformed. */
export class ThriftStruct {
  constructor(private readonly fields: ReadonlyMap<number, ThriftValue>) {}

  /** The first field that is present, for a union. */
  first(): readonly [id: number, value: ThriftValue] | undefined {
    for (const entry of this.fields) return entry;
    return undefined;
  }

  number(id: number): number | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && typeof value !== "number") throw new MalformedError();
    return value;
  }

  bigint(id: number): bigint | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && typeof value !== "bigint") throw new MalformedError();
    return value;
  }

  boolean(id: number): boolean | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && typeof value !== "boolean") throw new MalformedError();
    return value;
  }

  bytes(id: number): Buffer | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && !Buffer.isBuffer(value)) throw new MalformedError();
    return value;
  }

  text(id: number): string | undefined {
    return this.bytes(id)?.toString("utf8");
  }

  struct(id: number): ThriftStruct | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && !(value instanceof ThriftStruct)) throw new MalformedError();
    return value;
  }

  list(id: number): ThriftList | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && !(value instanceof ThriftList)) throw new MalformedError();
    return value;
  }

  map(id: number): ThriftMap | undefined {
    const value = this.fields.get(id);
    if (value !== undefined && !(value instanceof ThriftMap)) throw new MalformedError();
    return value;
  }
}

/** A list where it stands in its message, its bytes checked and its values read as they are asked for. */
export class ThriftList {
  constructor(
    readonly type: number,
    readonly count: number,
    private readonly bytes: Buffer,
    private readonly depth: number,
  ) {}

  *values(): Generator<ThriftValue> {
    const reader = new Reader(this.bytes);
    for (let index = 0; index < this.count; index++) yield reader.value(this.type, this.depth);
  }

  /** The values of a list of structs. */
  *structs(): Generator<ThriftStruct> {
    if (this.type !== TYPE.struct && this.count > 0) throw new MalformedError();
    for (const value of this.values()) yield value as ThriftStruct;
  }

  /** The values of a list of strings, as text. */
  *texts(): Generator<string> {
    if (this.type !== TYPE.string && this.count > 0) throw new MalformedError();
    for (const value of this.values()) yield (value as Buffer).toString("utf8");
  }
}

/** A map where it stands in its message, as `ThriftList` a list. */
export class ThriftMap {
  constructor(
    readonly keyType: number,
    readonly valueType: number,
    readonly count: number,
    private readonly bytes: Buffer,
    private readonly depth: number,
  ) {}

  *entries(): Generator<readonly [ThriftValue, ThriftValue]> {
    const reader = new Reader(this.bytes);
    for (let index = 0; index < this.count; index++) {
      yield [reader.value(this.keyType, this.depth), reader.value(this.valueType, this.depth)];
    }
  }
}

/** Reads values one after another from a whole message, or from a part of one. */
class Reader {
  at = 0;

  constructor(private readonly bytes: Buffer) {}

  /** Where the next `size` bytes start, which are there. */
  private take(size: number): number {
    const from = this.at;
    if (size < 0 || size > this.bytes.length - from) throw new MalformedError();
    this.at = from + size;
    return from;
  }

  byte(): number {
    return this.bytes.readUInt8(this.take(1));
  }

  i16(): number {
    return this.bytes.readInt16BE(this.take(2));
  }

  i32(): number {
    return this.bytes.readInt32BE(this.take(4));
  }

  string(): Buffer {
    const from = this.take(this.i32());
    return this.bytes.subarray(from, this.at);
  }

  value(type: number, depth: number): ThriftValue {
    switch (type) {
      case TYPE.bool:
        return this.byte() !== 0;
      case TYPE.byte:
        return this.bytes.readInt8(this.take(1));
      case TYPE.double:
        return this.bytes.readDoubleBE(this.take(8));
      case TYPE.i16:
        return this.i16();
      case TYPE.i32:
        return this.i32();
      case TYPE.i64:
        return this.bytes.readBigInt64BE(this.take(8));
      case TYPE.string:
        return this.string();
      case TYPE.struct:
        return this.struct(depth);
      case TYPE.set:
      case TYPE.list: {
        const element = this.byte();
        const count = this.i32();
        const from = this.at;
        this.skipMany(count, [element], depth);
        return new ThriftList(element, count, this.bytes.subarray(from, this.at), depth + 1);
      }
      case TYPE.map: {
        const key = this.byte();
        const value = this.byte();
        const count = this.i32();
        const from = this.at;
        this.skipMany(count, [key, value], depth);
        return new ThriftMap(key, value, count, this.bytes.subarray(from, this.at), depth + 1);
      }
      default:
        throw new MalformedError();
    }
  }

  struct(depth: number): ThriftStruct {
    const fields = new Map<number, ThriftValue>();
    this.eachField(depth, (id, type) => fields.set(id, this.value(type, depth + 1)));
    return new ThriftStruct(fields);
  }

  /** Every field of the struct that starts here, each id once. */
  private eachField(depth: number, read: (id: number, type: number) => void): void {
    if (depth >= MAX_DEPTH) throw new MalformedError();
    let seen: Set<number> | undefined;
    for (;;) {
      const type = this.byte();
      if (type === 0) return;
      const id = this.i16();
      seen ??= new Set();
      if (seen.has(id) || seen.size === MAX_FIELDS) throw new MalformedError();
      seen.add(id);
      read(id, type);
    }
  }

  /** `count` times one value of each of `types`, checked and not kept. */
  private skipMany(count: number, types: readonly number[], depth: number): void {
    // An empty map may name no types.
    if (count === 0) return;
    if (depth >= MAX_DEPTH) throw new MalformedError();
    const least = types.reduce((sum, type) => sum + leastSize(type), 0);
    checkedCount(count, least, this.bytes.length - this.at);
    if (types.every(isFixed)) {
      this.take(count * least);
      return;
    }
    for (let index = 0; index < count; index++) for (const type of types) this.skip(type, depth + 1);
  }

  private skip(type: number, depth: number): void {
    if (isFixed(type)) this.take(leastSize(type));
    else if (type === TYPE.string) this.take(this.i32());
    else if (type === TYPE.struct) this.eachField(depth, (_id, field) => this.skip(field, depth + 1));
    else this.value(type, depth);
  }
}

/** An answer that is an exception of the protocol, such as one for a method the server does not know. */
export class ThriftException extends Error {
  constructor(readonly text: string) {
    super("The server answered with a Thrift exception.");
    this.name = "ThriftException";
  }
}

/**
 * The struct of the reply to `name` under `sequence`, which is all of `bytes`.
 *
 * @throws {ThriftException} Where the reply is an exception of the protocol.
 * @throws {MalformedError} For any other bytes than one whole reply.
 */
export function decodeReply(bytes: Buffer, name: string, sequence: number): ThriftStruct {
  const reader = new Reader(bytes);
  const version = reader.i32() >>> 0;
  const kind = version & 0xff;
  if (version >>> 16 !== VERSION || (kind !== REPLY && kind !== EXCEPTION)) throw new MalformedError();
  if (reader.string().toString("latin1") !== name || reader.i32() !== sequence) throw new MalformedError();
  const answer = reader.struct(0);
  if (reader.at !== bytes.length) throw new MalformedError();
  if (kind === EXCEPTION) throw new ThriftException(answer.text(1) ?? "");
  return answer;
}

// Finding the end of a message

/** What is open around the place the scanner stands at. */
type Frame =
  | { readonly kind: "struct"; fields: number }
  /** `left` values, whose types repeat in the order of `types`. */
  | { readonly kind: "many"; left: number; readonly types: readonly number[] };

/** What the bytes the scanner waits for are. */
type Step = "version" | "name" | "sequence" | "field" | "field-id" | "string" | "list" | "map";

const STEP_BYTES: Readonly<Record<Step, number>> = {
  version: 4,
  name: 4,
  sequence: 4,
  field: 1,
  "field-id": 2,
  string: 4,
  list: 5,
  map: 6,
};

export class MessageScanner {
  /** The bytes of the message so far. */
  private read = 0;
  /** Bytes to pass without looking at them. */
  private passing = 0;
  private step: Step | "next" | "end" = "version";
  private readonly head = Buffer.alloc(8);
  private headBytes = 0;
  private fieldType = 0;
  private readonly open: Frame[] = [];

  /** @param maxBytes The most a message may be; what a peer states is held to what is left of it. */
  constructor(private readonly maxBytes: number) {}

  /** How many bytes of `chunk` belong to the message, or undefined where it goes on after them all. */
  feed(chunk: Uint8Array): number | undefined {
    let at = 0;
    for (;;) {
      if (this.passing > 0) {
        const passed = Math.min(this.passing, chunk.length - at);
        at += passed;
        this.read += passed;
        this.passing -= passed;
        if (this.passing > 0) return undefined;
      }
      if (this.step === "next") this.openNext();
      if (this.step === "end") return at;
      if (this.passing > 0 || this.step === "next") continue;
      const wanted = STEP_BYTES[this.step];
      while (this.headBytes < wanted) {
        const byte = chunk[at];
        if (byte === undefined) return undefined;
        this.head[this.headBytes++] = byte;
        at += 1;
        this.read += 1;
      }
      this.headBytes = 0;
      this.take(this.step);
    }
  }

  private left(): number {
    return this.maxBytes - this.read;
  }

  /** Acts on the head bytes of `step`, which are all there. */
  private take(step: Step): void {
    const { head } = this;
    switch (step) {
      case "version":
        if (head.readUInt16BE(0) !== VERSION) throw new MalformedError();
        this.step = "name";
        return;
      case "name":
        this.pass(checkedCount(head.readInt32BE(0), 1, MAX_NAME_BYTES));
        this.step = "sequence";
        return;
      case "sequence":
        this.push({ kind: "struct", fields: 0 });
        return;
      case "field":
        this.fieldType = head.readUInt8(0);
        if (this.fieldType === 0) {
          this.open.pop();
          this.step = "next";
        } else {
          this.step = "field-id";
        }
        return;
      case "field-id": {
        const struct = this.open.at(-1) as Frame & { kind: "struct" };
        struct.fields += 1;
        if (struct.fields > MAX_FIELDS) throw new MalformedError();
        this.value(this.fieldType);
        return;
      }
      case "string":
        this.pass(checkedCount(head.readInt32BE(0), 1, this.left()));
        this.step = "next";
        return;
      case "list":
        this.many(head.readInt32BE(1), [head.readUInt8(0)]);
        return;
      case "map":
        this.many(head.readInt32BE(2), [head.readUInt8(0), head.readUInt8(1)]);
        return;
    }
  }

  private pass(bytes: number): void {
    this.passing = bytes;
  }

  private push(frame: Frame): void {
    if (this.open.length >= MAX_DEPTH) throw new MalformedError();
    this.open.push(frame);
    this.step = "next";
  }

  /** The step after a value ended: the next field, the next value of a list or a map, or the message's end. */
  private openNext(): void {
    const frame = this.open.at(-1);
    if (frame === undefined) {
      this.step = "end";
    } else if (frame.kind === "struct") {
      this.step = "field";
    } else if (frame.left === 0) {
      this.open.pop();
    } else {
      const type = frame.types[(frame.types.length - (frame.left % frame.types.length)) % frame.types.length] as number;
      frame.left -= 1;
      this.value(type);
    }
  }

  private value(type: number): void {
    this.step = "next";
    if (isFixed(type)) this.pass(checkedCount(leastSize(type), 1, this.left()));
    else if (type === TYPE.string) this.step = "string";
    else if (type === TYPE.struct) this.push({ kind: "struct", fields: 0 });
    else if (type === TYPE.list || type === TYPE.set) this.step = "list";
    else if (type === TYPE.map) this.step = "map";
    else throw new MalformedError();
  }

  private many(count: number, types: readonly number[]): void {
    this.step = "next";
    if (count === 0) return;
    const least = types.reduce((sum, type) => sum + leastSize(type), 0);
    checkedCount(count, least, this.left());
    if (types.every(isFixed)) this.pass(count * least);
    else this.push({ kind: "many", left: count * types.length, types });
  }
}
