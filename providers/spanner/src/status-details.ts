/**
 * What `grpc-status-details-bin` says of a failed call: PostgreSQL's code of the fault, and how long to wait before an
 * aborted transaction is sent again. A trailer that is too long or does not parse says nothing.
 */
import type { Metadata } from "@grpc/grpc-js";
import { Reader } from "protobufjs/minimal.js";
import type { StatusDetails } from "./refusals";

const MAX_BYTES = 65_536;
const LENGTH = 2;
const field = (number: number, wire: number): number => (number << 3) | wire;

function fields(bytes: Uint8Array, read: (at: number, reader: Reader) => boolean): void {
  const reader = Reader.create(bytes);
  while (reader.pos < reader.len) {
    const at = reader.uint32();
    if (!read(at, reader)) reader.skipType(at & 7);
  }
}

/** The `metadata` of an `ErrorInfo`, whose member `pg_sqlerrcode` is the code. */
function sqlStateOf(bytes: Uint8Array): string | undefined {
  let found: string | undefined;
  fields(bytes, (at, reader) => {
    if (at !== field(3, LENGTH)) return false;
    let name = "";
    let value = "";
    fields(reader.bytes(), (inner, entry) => {
      if (inner === field(1, LENGTH)) name = entry.string();
      else if (inner === field(2, LENGTH)) value = entry.string();
      else return false;
      return true;
    });
    if (name === "pg_sqlerrcode" && /^[0-9A-Z]{5}$/.test(value)) found = value;
    return true;
  });
  return found;
}

/** The `retry_delay` of a `RetryInfo` in milliseconds. */
function delayOf(bytes: Uint8Array): number | undefined {
  let found: number | undefined;
  fields(bytes, (at, reader) => {
    if (at !== field(1, LENGTH)) return false;
    let seconds = 0;
    let nanos = 0;
    fields(reader.bytes(), (inner, delay) => {
      if (inner === field(1, 0)) seconds = Number(String(delay.int64()));
      else if (inner === field(2, 0)) nanos = delay.int32();
      else return false;
      return true;
    });
    found = seconds * 1000 + Math.ceil(nanos / 1_000_000);
    return true;
  });
  return found;
}

function read(bytes: Uint8Array): StatusDetails {
  let sqlState: string | undefined;
  let retryAfterMs: number | undefined;
  fields(bytes, (at, reader) => {
    if (at !== field(3, LENGTH)) return false;
    let type = "";
    let value: Uint8Array = new Uint8Array();
    fields(reader.bytes(), (inner, any) => {
      if (inner === field(1, LENGTH)) type = any.string();
      else if (inner === field(2, LENGTH)) value = any.bytes();
      else return false;
      return true;
    });
    if (type.endsWith("/google.rpc.ErrorInfo")) sqlState = sqlStateOf(value) ?? sqlState;
    if (type.endsWith("/google.rpc.RetryInfo")) retryAfterMs = delayOf(value) ?? retryAfterMs;
    return true;
  });
  return { ...(sqlState === undefined ? {} : { sqlState }), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

export function statusDetails(trailers: Metadata | undefined): StatusDetails {
  const [bytes] = trailers?.get("grpc-status-details-bin") ?? [];
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) return {};
  try {
    return read(bytes);
  } catch {
    // The status itself says what failed; its details only add to it.
    return {};
  }
}
