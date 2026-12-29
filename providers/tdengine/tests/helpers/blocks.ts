/** Writes what the server sends of a result: a block of rows in its layout, and the frames of a WebSocket. */

export interface FakeColumn {
  readonly name: string;
  readonly type: number;
  readonly precision?: number;
  readonly scale?: number;
}

const HEAD_BYTES = 28;
const FIXED: Readonly<Record<number, number>> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 4,
  7: 8,
  9: 8,
  11: 1,
  12: 2,
  13: 4,
  14: 8,
  17: 16,
  21: 8,
};

/** The bytes of a value of a fixed type; a decimal and a time are given as their whole number. */
function fixed(type: number, value: unknown): Buffer {
  const bytes = Buffer.alloc(FIXED[type]!);
  if (type === 1) bytes[0] = value === true ? 1 : 0;
  else if (type === 6) bytes.writeFloatLE(value as number);
  else if (type === 7) bytes.writeDoubleLE(value as number);
  else {
    let whole = BigInt.asUintN(bytes.length * 8, BigInt(value as bigint | number));
    for (let at = 0; at < bytes.length; at += 1) {
      bytes[at] = Number(whole & BigInt(255));
      whole >>= BigInt(8);
    }
  }
  return bytes;
}

function variable(type: number, value: unknown): Buffer {
  const body =
    type === 10
      ? Buffer.concat(
          [...(value as string)].map((each) => {
            const point = Buffer.alloc(4);
            point.writeUInt32LE(each.codePointAt(0)!);
            return point;
          }),
        )
      : typeof value === "string"
        ? Buffer.from(value, "utf8")
        : Buffer.from(value as Uint8Array);
  const large = type === 18 || type === 19;
  const length = Buffer.alloc(large ? 4 : 2);
  if (large) length.writeUInt32LE(body.length);
  else length.writeUInt16LE(body.length);
  return Buffer.concat([length, body]);
}

/** A block of `rows`, null for a cell without a value. */
export function encodeBlock(columns: readonly FakeColumn[], rows: readonly (readonly unknown[])[]): Buffer {
  const types = Buffer.alloc(columns.length * 5);
  const lengths = Buffer.alloc(columns.length * 4);
  const parts = columns.flatMap(({ type }, column) => {
    types[column * 5] = type;
    const cells = rows.map((row) => row[column]);
    if (FIXED[type] !== undefined) {
      const bitmap = Buffer.alloc(Math.ceil(rows.length / 8));
      const values = cells.map((cell, at) => {
        if (cell !== null) return fixed(type, cell);
        bitmap[at >> 3]! |= 0x80 >> (at & 7);
        return Buffer.alloc(FIXED[type]!);
      });
      const data = Buffer.concat(values);
      lengths.writeInt32LE(data.length, column * 4);
      return [bitmap, data];
    }
    const offsets = Buffer.alloc(rows.length * 4);
    let length = 0;
    const values = cells.map((cell, at) => {
      offsets.writeInt32LE(cell === null ? -1 : length, at * 4);
      const value = cell === null ? Buffer.alloc(0) : variable(type, cell);
      length += value.length;
      return value;
    });
    lengths.writeInt32LE(length, column * 4);
    return [offsets, ...values];
  });
  const head = Buffer.alloc(HEAD_BYTES);
  const block = Buffer.concat([head, types, lengths, ...parts, Buffer.alloc(1)]);
  block.writeInt32LE(1, 0);
  block.writeInt32LE(block.length, 4);
  block.writeInt32LE(rows.length, 8);
  block.writeInt32LE(columns.length, 12);
  return block;
}

/** The answer to a block request: a block, the end of the result, or an error. */
export function blockAnswer(
  request: bigint,
  id: bigint,
  answer: { readonly block: Buffer } | { readonly code: number; readonly message: string } | "end",
): Buffer {
  const failed = answer !== "end" && "code" in answer ? answer : { code: 0, message: "" };
  const message = Buffer.from(failed.message, "utf8");
  const head = Buffer.alloc(42);
  head.fill(0xff, 0, 8);
  head.writeBigUInt64LE(BigInt(7), 8);
  head.writeUInt16LE(1, 16);
  head.writeBigUInt64LE(request, 26);
  head.writeUInt32LE(failed.code, 34);
  head.writeUInt32LE(message.length, 38);
  if (failed.code !== 0) return Buffer.concat([head, message]);
  const result = Buffer.alloc(9);
  result.writeBigUInt64LE(id, 0);
  if (answer === "end") {
    result[8] = 1;
    return Buffer.concat([head, result]);
  }
  const { block } = answer as { readonly block: Buffer };
  const length = Buffer.alloc(4);
  length.writeUInt32LE(block.length);
  return Buffer.concat([head, result, length, block]);
}

/** A frame as a server sends one: `first` is its first byte, 0x81 a whole text and 0x82 a whole binary message. */
export function serverFrame(first: number, body: Uint8Array | string): Buffer {
  const bytes = Buffer.from(body as string);
  const { length } = bytes;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  head[0] = first;
  head[1] = length < 126 ? length : length < 65_536 ? 126 : 127;
  if (head.length === 4) head.writeUInt16BE(length, 2);
  if (head.length === 10) head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, bytes]);
}
