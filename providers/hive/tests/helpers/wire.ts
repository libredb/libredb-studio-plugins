/**
 * Thrift's binary protocol as the test server writes and reads it. It is written apart from the package's codec, so a
 * mistake in that one is not repeated here.
 */
export type WireField = readonly [id: number, value: WireValue];
/** A value with its type: a struct's fields, a list's values and a map's pairs hold values of the same form. */
export type WireValue =
  | { readonly bool: boolean }
  | { readonly byte: number }
  | { readonly double: number }
  | { readonly i16: number }
  | { readonly i32: number }
  | { readonly i64: bigint | number }
  | { readonly string: string | Uint8Array }
  | { readonly struct: readonly WireField[] }
  | { readonly list: readonly WireValue[]; readonly of: number }
  | { readonly map: readonly (readonly [WireValue, WireValue])[]; readonly key: number; readonly value: number };

function typeOf(value: WireValue): number {
  if ("bool" in value) return 2;
  if ("byte" in value) return 3;
  if ("double" in value) return 4;
  if ("i16" in value) return 6;
  if ("i32" in value) return 8;
  if ("i64" in value) return 10;
  if ("string" in value) return 11;
  if ("struct" in value) return 12;
  return "map" in value ? 13 : 15;
}

function number(bytes: number, value: bigint): Buffer {
  const out = Buffer.alloc(bytes);
  let rest = BigInt.asUintN(bytes * 8, value);
  for (let at = bytes - 1; at >= 0; at--) {
    out[at] = Number(rest & BigInt(255));
    rest >>= BigInt(8);
  }
  return out;
}

const text = (value: string | Uint8Array): Buffer => {
  const bytes = Buffer.from(value as Uint8Array);
  return Buffer.concat([number(4, BigInt(bytes.length)), bytes]);
};

function wireValue(value: WireValue): Buffer {
  if ("bool" in value) return number(1, BigInt(value.bool ? 1 : 0));
  if ("byte" in value) return number(1, BigInt(value.byte));
  if ("double" in value) {
    const out = Buffer.alloc(8);
    out.writeDoubleBE(value.double);
    return out;
  }
  if ("i16" in value) return number(2, BigInt(value.i16));
  if ("i32" in value) return number(4, BigInt(value.i32));
  if ("i64" in value) return number(8, BigInt(value.i64));
  if ("string" in value) return text(value.string);
  if ("struct" in value) return wireStruct(value.struct);
  if ("map" in value) {
    const pairs = value.map.flatMap(([key, each]) => [wireValue(key), wireValue(each)]);
    return Buffer.concat([Buffer.of(value.key, value.value), number(4, BigInt(value.map.length)), ...pairs]);
  }
  return Buffer.concat([Buffer.of(value.of), number(4, BigInt(value.list.length)), ...value.list.map(wireValue)]);
}

function wireStruct(fields: readonly WireField[]): Buffer {
  const parts = fields.map(([id, value]) =>
    Buffer.concat([Buffer.of(typeOf(value)), number(2, BigInt(id)), wireValue(value)]),
  );
  return Buffer.concat([...parts, Buffer.of(0)]);
}

/** A whole message: of a reply unless `kind` says otherwise. */
export function wireMessage(name: string, sequence: number, fields: readonly WireField[], kind = 2): Buffer {
  return Buffer.concat([Buffer.of(0x80, 1, 0, kind), text(name), number(4, BigInt(sequence)), wireStruct(fields)]);
}

/** What was read of a message: a struct by its field ids, a map by its keys, a string as text where it is text. */
export type Plain = boolean | number | bigint | string | readonly Plain[] | { readonly [key: string]: Plain };

export interface ReadCall {
  readonly name: string;
  readonly sequence: number;
  /** Field 1 of the call: its request. */
  readonly request: { readonly [id: string]: Plain };
  /** The bytes the message took. */
  readonly bytes: number;
}

/** Reads the call at the start of `bytes`, or answers undefined where it is not all there yet. */
export function readCall(bytes: Buffer): ReadCall | undefined {
  let at = 0;
  const signed = (size: number): bigint => {
    const slice = bytes.subarray(at, at + size);
    if (slice.length < size) throw new RangeError("short");
    at += size;
    return BigInt.asIntN(size * 8, BigInt(`0x${slice.toString("hex")}`));
  };
  const read = (type: number): Plain => {
    switch (type) {
      case 2:
        return signed(1) !== BigInt(0);
      case 3:
        return Number(signed(1));
      case 6:
        return Number(signed(2));
      case 8:
        return Number(signed(4));
      case 10:
        return signed(8);
      case 11: {
        const length = Number(signed(4));
        if (bytes.length < at + length) throw new RangeError("short");
        at += length;
        const slice = bytes.subarray(at - length, at);
        const string = slice.toString("utf8");
        return Buffer.from(string).equals(slice) ? string : slice.toString("hex");
      }
      case 12: {
        const out: Record<string, Plain> = {};
        for (;;) {
          const field = Number(signed(1));
          if (field === 0) return out;
          const id = Number(signed(2));
          out[id] = read(field);
        }
      }
      case 13: {
        const [key, value, count] = [Number(signed(1)), Number(signed(1)), Number(signed(4))];
        const out: Record<string, Plain> = {};
        for (let index = 0; index < count; index++) {
          const name = String(read(key));
          out[name] = read(value);
        }
        return out;
      }
      default:
        throw new Error(`the test server reads no type ${type}`);
    }
  };
  try {
    if (signed(4) !== BigInt.asIntN(32, BigInt(0x80010001))) throw new Error("not a strict call");
    const name = String(read(11));
    const sequence = Number(signed(4));
    const fields = read(12) as Record<string, Plain>;
    return { name, sequence, request: fields[1] as Record<string, Plain>, bytes: at };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}
