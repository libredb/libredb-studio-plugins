/** The body of a batch as a client writes it: protobuf metadata of each message, with its length before it. */
import type { FakeEntry } from "./pulsar-server";

export interface Single {
  readonly value?: Buffer | string | null;
  readonly key?: string;
  readonly keyIsBase64?: boolean;
  readonly properties?: readonly (readonly [string, string])[];
  readonly eventTime?: number;
  /** Fields this package passes over, as they are written. */
  readonly more?: Buffer;
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  for (; rest >= 0x80; rest = Math.floor(rest / 0x80)) bytes.push((rest % 0x80) | 0x80);
  return Buffer.from([...bytes, rest]);
}

export const field = (number: number, value: number): Buffer => Buffer.concat([varint(number * 8), varint(value)]);

export function bytesField(number: number, value: Buffer | string): Buffer {
  const bytes = Buffer.from(value as string);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function single({ value = "", key, keyIsBase64, properties = [], eventTime, more }: Single): Buffer {
  const payload = Buffer.from(value ?? "");
  const metadata = Buffer.concat([
    ...properties.map(([name, text]) => bytesField(1, Buffer.concat([bytesField(1, name), bytesField(2, text)]))),
    ...(key === undefined ? [] : [bytesField(2, key)]),
    field(3, payload.length),
    ...(eventTime === undefined ? [] : [field(5, eventTime)]),
    ...(keyIsBase64 === undefined ? [] : [field(6, keyIsBase64 ? 1 : 0)]),
    ...(more === undefined ? [] : [more]),
    ...(value === null ? [field(9, 1)] : []),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(metadata.length);
  return Buffer.concat([length, metadata, payload]);
}

export const batchOf = (messages: readonly Single[]): Buffer => Buffer.concat(messages.map(single));

/** An entry that is a batch of these messages. */
export function batchEntry(messages: readonly Single[], headers: Readonly<Record<string, string>> = {}): FakeEntry {
  return { headers: { "num-batch-message": String(messages.length), ...headers }, body: batchOf(messages) };
}
