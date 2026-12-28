/** Times as this package shows them: ISO 8601 in UTC, to the millisecond. */
import { ChirpstackFailure } from "./errors";
import type { Timestamp } from "./messages";

/** @throws {ChirpstackFailure} For a time no calendar date can hold. */
export function isoTime(time: Timestamp): string {
  const date = new Date(Number(time.seconds) * 1000 + Math.floor(time.nanos / 1e6));
  if (Number.isNaN(date.getTime()))
    throw new ChirpstackFailure("query", "ChirpStack sent a time outside the calendar, which cannot be shown.");
  return date.toISOString();
}

/** A protobuf timestamp as a loaded message holds it: 64-bit seconds as text and nanoseconds as a number. */
function isTimestamp(value: object): value is Timestamp {
  const { seconds, nanos } = value as Partial<Timestamp>;
  return Object.keys(value).length === 2 && typeof seconds === "string" && typeof nanos === "number";
}

/** A message with every timestamp in it, at any depth, as its ISO text. */
export function withReadableTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withReadableTimes);
  if (typeof value !== "object" || value === null) return value;
  if (isTimestamp(value)) return isoTime(value);
  return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, withReadableTimes(member)]));
}
