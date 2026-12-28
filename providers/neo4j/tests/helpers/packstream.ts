/**
 * PackStream and Bolt's framing as a server writes them, for tests of the package's message reader, and the driver's
 * own readers of the two, which that reader is compared with.
 */
import { createRequire } from "node:module";

/** A structure of the wire: a signature and fields. */
export class Struct {
  constructor(
    readonly signature: number,
    readonly fields: readonly unknown[],
  ) {}
}

/** A number written as a 64 bit float whatever its value. */
export class Float {
  constructor(readonly value: number) {}
}

/** A value whose bytes a test wrote itself. */
export class Raw {
  constructor(readonly bytes: Buffer) {}
}

/** The marker of a value with a size: in the marker itself below 16, else behind the one of 8, 16 or 32 bits. */
function sized(tiny: number | undefined, wide: number, size: number): Buffer {
  if (tiny !== undefined && size < 16) return Buffer.of(tiny | size);
  if (size < 0x100) return Buffer.of(wide, size);
  if (size < 0x10000) return Buffer.of(wide + 1, size >> 8, size & 0xff);
  const out = Buffer.of(wide + 2, 0, 0, 0, 0);
  out.writeUInt32BE(size, 1);
  return out;
}

function packInteger(value: bigint): Buffer {
  if (value >= -16 && value < 128) return Buffer.of(Number(value) & 0xff);
  const bytes = value >= -128 && value < 128 ? 1 : value >= -32768 && value < 32768 ? 2 : 4;
  if (value >= -2147483648 && value < 2147483648) {
    const out = Buffer.alloc(1 + bytes);
    out[0] = bytes === 1 ? 0xc8 : bytes === 2 ? 0xc9 : 0xca;
    out.writeIntBE(Number(value), 1, bytes);
    return out;
  }
  const out = Buffer.alloc(9, 0xcb);
  out.writeBigInt64BE(value, 1);
  return out;
}

/** `value` as PackStream: an integer number and a bigint as an integer, another number as a float. */
export function pack(value: unknown): Buffer {
  if (value === null || value === undefined) return Buffer.of(0xc0);
  if (typeof value === "boolean") return Buffer.of(value ? 0xc3 : 0xc2);
  if (typeof value === "bigint" || Number.isSafeInteger(value)) return packInteger(BigInt(value as number));
  if (typeof value === "number" || value instanceof Float) {
    const out = Buffer.alloc(9, 0xc1);
    out.writeDoubleBE(typeof value === "number" ? value : value.value, 1);
    return out;
  }
  if (typeof value === "string") {
    const text = Buffer.from(value);
    return Buffer.concat([sized(0x80, 0xd0, text.length), text]);
  }
  if (value instanceof Raw) return value.bytes;
  if (Buffer.isBuffer(value)) return Buffer.concat([sized(undefined, 0xcc, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([sized(0x90, 0xd4, value.length), ...value.map(pack)]);
  if (value instanceof Struct) {
    return Buffer.concat([Buffer.of(0xb0 | value.fields.length, value.signature), ...value.fields.map(pack)]);
  }
  const entries = Object.entries(value as object);
  return Buffer.concat([sized(0xa0, 0xd8, entries.length), ...entries.flat().map(pack)]);
}

export const RECORD = 0x71;
export const SUCCESS = 0x70;
export const FAILURE = 0x7f;
export const IGNORED = 0x7e;

/** A record message of `cells`. */
export function record(cells: readonly unknown[]): Buffer {
  return pack(new Struct(RECORD, [cells]));
}

/** `message` in chunks of at most `chunk` bytes, with its end. */
export function framed(message: Buffer, chunk = 0xffff): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; at < message.length; at += chunk) {
    const part = message.subarray(at, at + chunk);
    parts.push(Buffer.of(part.length >> 8, part.length & 0xff), part);
  }
  return Buffer.concat([...parts, Buffer.of(0, 0)]);
}

/** The driver's own modules, which publish no types. */
const internal = createRequire(createRequire(import.meta.url).resolve("neo4j-driver-lite"));
const bolt = (name: string) => internal(`neo4j-driver-bolt-connection/lib/${name}`);

/** The driver's buffer over `bytes`, as its channel hands them on. */
export function channelBuffer(bytes: Buffer): { remaining(): number; readSlice(length: number): { _buffer: Buffer } } {
  return new (bolt("channel/channel-buf").default)(bytes);
}

/** The driver's reader of messages; its buffers answer their bytes through `bytesOf`. */
export function driverDechunker(): { onmessage: (message: unknown) => void; write(bytes: unknown): void } {
  return new (bolt("channel/chunking").Dechunker)();
}

/** Every byte left in a buffer of the driver. */
export function bytesOf(buffer: unknown): Buffer {
  const read = buffer as { hasRemaining(): boolean; readUInt8(): number };
  const out: number[] = [];
  while (read.hasRemaining()) out.push(read.readUInt8());
  return Buffer.from(out);
}

/** A message as the driver's protocol of Bolt 5.8 reads it, each structure it knows as its class. */
export function driverReads(message: Buffer): { readonly signature: number; readonly fields: readonly unknown[] } {
  const Protocol = bolt("bolt/bolt-protocol-v5x8").default;
  const chunker = { write: () => undefined };
  return new Protocol(
    {},
    chunker,
    {},
    () => ({}),
    undefined,
    () => undefined,
  ).unpack(channelBuffer(message));
}
