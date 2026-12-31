/**
 * What the server answers as the cells that show it. A value is shown as text where its bytes are UTF-8 without a NUL,
 * and as base64 otherwise. A cell is cut.
 */
import { isUtf8 } from "node:buffer";
import { isRawNumber } from "./answer";

/** The most bytes of a value that a cell shows. */
export const CELL_BYTES = 262_144;
/** As many bytes as `CELL_BYTES` characters of base64 hold. */
const BASE64_BYTES = (CELL_BYTES / 4) * 3;

export interface Shown {
  readonly value: string;
  readonly encoding: "utf8" | "base64" | "empty";
  readonly cut: boolean;
}

/** The end of the first `most` bytes of a UTF-8 text without the start of a character that would be cut in two. */
function wholeEnd(text: Buffer, most: number): number {
  let end = most;
  // A byte that goes on with a character has the bits 10 in front.
  while (end > 0 && ((text[end] as number) & 0xc0) === 0x80) end -= 1;
  return end;
}

export const isText = (data: Buffer): boolean => isUtf8(data) && !data.includes(0);

/** The bytes of a value the server wrote as base64. It writes null for none. */
export const bytesOf = (value: string | null): Buffer => Buffer.from(value ?? "", "base64");

/** `data` as a cell, always in base64 where `asBase64` is set. */
export function shownData(data: Buffer, asBase64: boolean): Shown {
  if (data.length === 0) return { value: "", encoding: "empty", cut: false };
  if (!asBase64 && isText(data)) {
    const cut = data.length > CELL_BYTES;
    return { value: data.toString("utf8", 0, cut ? wholeEnd(data, CELL_BYTES) : data.length), encoding: "utf8", cut };
  }
  return { value: data.toString("base64", 0, BASE64_BYTES), encoding: "base64", cut: data.length > BASE64_BYTES };
}

/** A number of the server as a cell: the text of its digits where a double would change it. */
export function numberCell(value: unknown): number | string | null {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? value.rawJSON : null;
}

/** A text as a cell, null for an empty one, which is how Consul writes that there is none. */
export const textCell = (value: string): string | null => (value === "" ? null : value);
