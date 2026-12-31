/**
 * A stored value as the cells that show it. Text is shown as text where the bytes are UTF-8 without a NUL, and base64
 * otherwise; `size` is the whole value's, also where the cell is cut.
 */
import { isUtf8 } from "node:buffer";
import { figureOf, isRawNumber } from "./answer";

/** The most a cell shows of a value. */
export const VALUE_BYTES = 262_144;

export interface Shown {
  readonly text: string;
  readonly encoding: "utf8" | "base64" | null;
  readonly cut: boolean;
}

/** As many bytes as `VALUE_BYTES` characters of base64 hold. */
const BASE64_BYTES = (VALUE_BYTES / 4) * 3;

/** `bytes` without the start of a character whose end was cut off. */
function wholeCharacters(bytes: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back] as number;
    if (byte < 0x80) return bytes;
    if (byte < 0xc0) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
    return length > back ? bytes.subarray(0, -back) : bytes;
  }
  return bytes;
}

/** The first bytes of a value of `size` bytes as a cell. */
export function shownValue(first: Buffer, size: number): Shown {
  if (size === 0) return { text: "", encoding: null, cut: false };
  const value = first.subarray(0, VALUE_BYTES);
  const cut = size > value.length;
  const text = cut ? wholeCharacters(value) : value;
  if (isUtf8(text) && !text.includes(0)) return { text: text.toString("utf8"), encoding: "utf8", cut };
  return {
    text: value.toString("base64", 0, BASE64_BYTES),
    encoding: "base64",
    cut: size > Math.min(value.length, BASE64_BYTES),
  };
}

/** A figure of an answer as a cell: a number where one holds its digits, its digits as text otherwise. */
export function shownFigure(value: unknown): number | string | null {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? value.rawJSON : null;
}

/** The end of the year 9999, behind which RFC 3339 writes no time. */
const MAX_MS = 253_402_300_799_999;

/** Milliseconds since 1970 as RFC 3339, or null for 0, which stands for never, and for what is no moment. */
export function shownMoment(value: unknown): string | null {
  const ms = figureOf(value);
  return ms === undefined || !Number.isInteger(ms) || ms <= 0 || ms > MAX_MS ? null : new Date(ms).toISOString();
}
