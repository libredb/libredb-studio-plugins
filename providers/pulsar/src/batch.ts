/**
 * The messages of a batch, which the server hands out as it is stored: for each message a length of four bytes, its
 * metadata as a protobuf message (`SingleMessageMetadata` of PulsarApi.proto) and its payload. Only the fields a row
 * shows are read, and a message that is passed over is not built.
 */

/** The most of one key, and of the properties of one message, that is read. */
export const KEY_BYTES = 65_536;
const PROPERTIES_BYTES = 65_536;
const MAX_PROPERTIES = 1_000;

export interface BatchMessage {
  /** Its number in the batch, from 0. */
  readonly index: number;
  readonly key: string | undefined;
  /** Whether the key is one of bytes, which stands in base64. */
  readonly keyIsBase64: boolean;
  readonly keyCut: boolean;
  /** Its properties, or undefined where they are longer than is read. */
  readonly properties: Readonly<Record<string, string>> | undefined;
  readonly eventTime: number;
  /** Undefined for a null value. Shorter than `size` where the batch was cut inside it. */
  readonly payload: Buffer | undefined;
  readonly size: number;
}

/** How a batch ended: with its last message, or where it is no batch any more or was cut. */
export type BatchEnd = "whole" | "broken";

class BrokenBatch extends Error {}

/** Reads the fields of one protobuf message in `bytes` from `at` to `end`. */
class Fields {
  constructor(
    readonly bytes: Buffer,
    private at: number,
    private readonly end: number,
  ) {
    if (end > bytes.length) throw new BrokenBatch();
  }

  get done(): boolean {
    return this.at >= this.end;
  }

  /** A number of at most 64 bits; past 2^53 it is only told apart from a smaller one. */
  varint(): number {
    let value = 0;
    for (let digit = 0; digit < 10; digit += 1) {
      if (this.done) throw new BrokenBatch();
      const byte = this.bytes[this.at] as number;
      this.at += 1;
      value += (byte & 0x7f) * 2 ** (7 * digit);
      if (byte < 0x80) return value;
    }
    throw new BrokenBatch();
  }

  /** The start and the end of a field that states its length. */
  range(): readonly [start: number, end: number] {
    const length = this.varint();
    const start = this.at;
    if (length > this.end - start) throw new BrokenBatch();
    this.at += length;
    return [start, this.at];
  }

  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 2) this.range();
    else if (wireType === 1 || wireType === 5) {
      this.at += wireType === 1 ? 8 : 4;
      if (this.at > this.end) throw new BrokenBatch();
    } else throw new BrokenBatch();
  }
}

/** One property: field 1 is its name and field 2 its value. */
function propertyOf(bytes: Buffer, [start, end]: readonly [number, number]): readonly [string, string] {
  const fields = new Fields(bytes, start, end);
  const texts = ["", ""];
  while (!fields.done) {
    const tag = fields.varint();
    if (tag === 10 || tag === 18) texts[tag === 10 ? 0 : 1] = bytes.toString("utf8", ...fields.range());
    else fields.skip(tag % 8);
  }
  return texts as unknown as readonly [string, string];
}

type Metadata = Omit<BatchMessage, "index" | "payload"> & { readonly isNull: boolean };

const PROPERTY = 10; // 1, a length
const PARTITION_KEY = 18; // 2, a length
const PAYLOAD_SIZE = 24; // 3, a varint
const EVENT_TIME = 40; // 5, a varint
const KEY_IN_BASE64 = 48; // 6, a varint
const NULL_VALUE = 72; // 9, a varint

/** The metadata between `start` and `end`. Of a message that is passed over only the size is read. */
function metadataOf(bytes: Buffer, start: number, end: number, isPassedOver: boolean): Metadata {
  const fields = new Fields(bytes, start, end);
  let [size, eventTime, isNull, keyIsBase64, held] = [-1, 0, false, false, 0];
  let key: readonly [number, number] | undefined;
  const properties: (readonly [number, number])[] = [];
  while (!fields.done) {
    const tag = fields.varint();
    if (tag === PAYLOAD_SIZE) size = fields.varint();
    else if (isPassedOver) fields.skip(tag % 8);
    else if (tag === PROPERTY) {
      const range = fields.range();
      held += range[1] - range[0];
      if (held <= PROPERTIES_BYTES && properties.length <= MAX_PROPERTIES) properties.push(range);
    } else if (tag === PARTITION_KEY) key = fields.range();
    else if (tag === EVENT_TIME) eventTime = fields.varint();
    else if (tag === KEY_IN_BASE64) keyIsBase64 = fields.varint() === 1;
    else if (tag === NULL_VALUE) isNull = fields.varint() === 1;
    else fields.skip(tag % 8);
  }
  if (size < 0) throw new BrokenBatch();
  const isTooLong = held > PROPERTIES_BYTES || properties.length > MAX_PROPERTIES;
  const [from, to] = key ?? [0, 0];
  return {
    size,
    eventTime,
    isNull,
    keyIsBase64,
    key: key === undefined ? undefined : bytes.toString("utf8", from, Math.min(to, from + KEY_BYTES)),
    keyCut: to - from > KEY_BYTES,
    properties: isTooLong ? undefined : Object.fromEntries(properties.map((range) => propertyOf(bytes, range))),
  };
}

/**
 * The messages of `body` from number `skip` to `count`, one by one. `isCut` says that the body goes on behind what was
 * kept of it: the message the cut falls into is still answered, with what there is of its payload.
 */
export function* messagesOf(
  body: Buffer,
  count: number,
  skip: number,
  isCut: boolean,
): Generator<BatchMessage, BatchEnd> {
  let at = 0;
  try {
    for (let index = 0; index < count; index += 1) {
      if (at + 4 > body.length) return "broken";
      const start = at + 4;
      const end = start + body.readUInt32BE(at);
      const isPassedOver = index < skip;
      const { isNull, ...metadata } = metadataOf(body, start, end, isPassedOver);
      const behind = end + metadata.size;
      const isWhole = behind <= body.length;
      if (!isWhole && !isCut) return "broken";
      if (!isPassedOver) yield { index, ...metadata, payload: isNull ? undefined : body.subarray(end, behind) };
      if (!isWhole) return "broken";
      at = behind;
    }
    return "whole";
  } catch (error) {
    if (error instanceof BrokenBatch) return "broken";
    throw error;
  }
}
