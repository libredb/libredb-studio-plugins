/**
 * The bytes of the thin client protocol, little endian, both ways. A reader never looks past the bytes it was given:
 * every length and every count is held against what is left before anything is made of it.
 */
import { unreadable } from "./errors";

/** The codes in front of the values the protocol itself is written with. */
export const TYPE = Object.freeze({ string: 9, uuid: 10, bytes: 12, null: 101 });

export class Writer {
  readonly #parts: Buffer[] = [];

  #put(size: number, write: (part: Buffer) => void): this {
    const part = Buffer.alloc(size);
    write(part);
    this.#parts.push(part);
    return this;
  }

  u8(value: number): this {
    return this.#put(1, (part) => part.writeUInt8(value));
  }

  i16(value: number): this {
    return this.#put(2, (part) => part.writeInt16LE(value));
  }

  i32(value: number): this {
    return this.#put(4, (part) => part.writeInt32LE(value));
  }

  i64(value: bigint): this {
    return this.#put(8, (part) => part.writeBigInt64LE(value));
  }

  flags(...values: readonly boolean[]): this {
    this.#parts.push(Buffer.from(values.map(Number)));
    return this;
  }

  /** A text behind its code and its length, or the code of null. */
  text(value: string | undefined): this {
    return value === undefined ? this.u8(TYPE.null) : this.#sized(TYPE.string, Buffer.from(value, "utf8"));
  }

  bytes(value: Buffer): this {
    return this.#sized(TYPE.bytes, value);
  }

  #sized(code: number, value: Buffer): this {
    this.u8(code).i32(value.length).#parts.push(value);
    return this;
  }

  /** What was written, behind its own length. */
  message(): Buffer {
    const body = Buffer.concat(this.#parts);
    return Buffer.concat([new Writer().i32(body.length).#parts[0]!, body]);
  }
}

export class Reader {
  at = 0;

  constructor(readonly bytes: Buffer) {}

  get left(): number {
    return this.bytes.length - this.at;
  }

  /** Passes over `size` bytes and answers where they begin. */
  skip(size: number): number {
    if (size < 0 || size > this.left) throw unreadable();
    const { at } = this;
    this.at += size;
    return at;
  }

  u8(): number {
    return this.bytes.readUInt8(this.skip(1));
  }

  i8(): number {
    return this.bytes.readInt8(this.skip(1));
  }

  i16(): number {
    return this.bytes.readInt16LE(this.skip(2));
  }

  u16(): number {
    return this.bytes.readUInt16LE(this.skip(2));
  }

  i32(): number {
    return this.bytes.readInt32LE(this.skip(4));
  }

  i64(): bigint {
    return this.bytes.readBigInt64LE(this.skip(8));
  }

  f32(): number {
    return this.bytes.readFloatLE(this.skip(4));
  }

  f64(): number {
    return this.bytes.readDoubleLE(this.skip(8));
  }

  flag(): boolean {
    return this.u8() !== 0;
  }

  /** The next `size` bytes, which stay those of the message. */
  take(size: number): Buffer {
    const at = this.skip(size);
    return this.bytes.subarray(at, at + size);
  }

  /** A number of things of at least `size` bytes each, so no more of them than the bytes that are left can hold. */
  count(size: number): number {
    const count = this.i32();
    if (count < 0 || count * size > this.left) throw unreadable();
    return count;
  }

  /** The bytes behind their length. */
  sized(): Buffer {
    return this.take(this.count(1));
  }

  /** A text behind its code, or undefined for null. */
  text(): string | undefined {
    const code = this.u8();
    if (code === TYPE.null) return undefined;
    if (code !== TYPE.string) throw unreadable();
    return this.sized().toString("utf8");
  }

  /** A text that is there. */
  words(): string {
    const text = this.text();
    if (text === undefined) throw unreadable();
    return text;
  }

  /** A UUID without its code: two halves, each little endian. */
  uuid(): string {
    const digits = [this.i64(), this.i64()]
      .map((half) => BigInt.asUintN(64, half).toString(16).padStart(16, "0"))
      .join("");
    return [
      [0, 8],
      [8, 12],
      [12, 16],
      [16, 20],
      [20, 32],
    ]
      .map(([from, to]) => digits.slice(from, to))
      .join("-");
  }

  /** Holds a message to its end: bytes left behind the last value are not the protocol's. */
  end(): void {
    if (this.left !== 0) throw unreadable();
  }
}
