/**
 * What the server answers as the cells that show it. Data is shown as text where its bytes are UTF-8 without a NUL,
 * and as base64 otherwise. A cell is cut; the whole length stands in `dataLength` beside it.
 */
import { isUtf8 } from "node:buffer";
import type { AccessEntry, Identity } from "./records";
import { lettersOf } from "./acl";

/** The most bytes of a value that a cell shows. */
export const CELL_BYTES = 262_144;
export const CUT = "Values were cut at 256 KiB; dataLength is the whole.";

/** As many bytes as `CELL_BYTES` characters of base64 hold. */
const BASE64_BYTES = (CELL_BYTES / 4) * 3;
/** The furthest a date goes on either side of 1970, in milliseconds. */
const MAX_DATE = 8_640_000_000_000_000;

export interface Shown {
  readonly value: string | null;
  readonly encoding: "utf8" | "base64" | "empty" | null;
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

/** `data` as a cell. Null is no data, which is not an empty value. */
export function shownData(data: Buffer | null): Shown {
  if (data === null) return { value: null, encoding: null, cut: false };
  if (data.length === 0) return { value: "", encoding: "empty", cut: false };
  if (isText(data)) {
    const cut = data.length > CELL_BYTES;
    return { value: data.toString("utf8", 0, cut ? wholeEnd(data, CELL_BYTES) : data.length), encoding: "utf8", cut };
  }
  return { value: data.toString("base64", 0, BASE64_BYTES), encoding: "base64", cut: data.length > BASE64_BYTES };
}

/** A number of the server's log of changes, or a session's, as `zkCli.sh` writes it. */
export const hexOf = (value: bigint): string => `0x${BigInt.asUintN(64, value).toString(16)}`;

/** A time in milliseconds since 1970, or null for the nodes that were there from the start. */
export function timeOf(value: bigint): string | null {
  const milliseconds = Number(value);
  if (milliseconds === 0) return null;
  return Math.abs(milliseconds) > MAX_DATE ? String(value) : new Date(milliseconds).toISOString();
}

/** The session an ephemeral node belongs to. A value of 0 is none. */
export const ownerOf = (value: bigint): string | null => (value === BigInt(0) ? null : hexOf(value));

/** The user of an identity. What a digest has behind it, the hash of its password, is left out. */
export function idOf({ scheme, id }: Identity): string {
  const end = scheme === "digest" ? id.indexOf(":") : -1;
  return end === -1 ? id : id.slice(0, end);
}

export const accessCells = (entry: AccessEntry): readonly [scheme: string, id: string, permissions: string] => [
  entry.scheme,
  idOf(entry),
  lettersOf(entry.permissions),
];
