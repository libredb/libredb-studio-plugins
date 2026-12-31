/**
 * How a cell arrives. The server names a type for each column and writes its values as JSON: a time as a whole number
 * in its unit, a binary value as the list of its bytes, and a number past 2^53 with all of its digits, which stay as
 * text. NaN and the infinities come as null.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { isRawNumber, numbersAsTexts } from "@libredb/provider-sdk/values";
import type { HeadColumn } from "./answer";
import { writtenAs, type Written } from "./times";

export type Converter = (cell: unknown) => unknown;

/** The most bytes of a binary value that are shown, two digits each. */
const MAX_BYTES = 524_288;

const isBinary = (type: string): boolean => type === "Binary" || type.startsWith("Vector");

/** The digits of a whole number, however the parse kept it, or undefined for another value. */
function digitsOf(cell: unknown): string | undefined {
  if (isRawNumber(cell)) return /^-?\d+$/.test(cell.rawJSON) ? cell.rawJSON : undefined;
  return Number.isSafeInteger(cell) ? String(cell) : undefined;
}

const written =
  (write: Written): Converter =>
  (cell) => {
    const digits = digitsOf(cell);
    return (digits === undefined ? undefined : write(BigInt(digits))) ?? numbersAsTexts(cell);
  };

const float: Converter = (cell) => (isRawNumber(cell) ? Number(cell.rawJSON) : cell);

/** The first bytes of a binary value and how many it has; a very long list comes as the text the server wrote. */
function bytesOf(cell: unknown): { readonly first: readonly unknown[]; readonly count: number } | undefined {
  if (Array.isArray(cell)) return { first: cell.slice(0, MAX_BYTES), count: cell.length };
  if (typeof cell !== "string" || !/^\[\d/.test(cell)) return undefined;
  let count = 1;
  for (let at = cell.indexOf(","); at !== -1; at = cell.indexOf(",", at + 1)) count += 1;
  // A byte takes at most three digits and a comma.
  const first = cell.slice(1, 1 + 4 * MAX_BYTES).split(",", MAX_BYTES);
  return { first: first.map((byte) => Number.parseInt(byte, 10)), count };
}

const binary: Converter = (cell) => {
  const bytes = bytesOf(cell);
  if (bytes === undefined) return cell;
  const { first, count } = bytes;
  const isByte = (byte: unknown): byte is number =>
    Number.isInteger(byte) && (byte as number) >= 0 && (byte as number) < 256;
  if (!first.every(isByte)) return numbersAsTexts(cell);
  const more = count > first.length ? `... (${count.toLocaleString("en-US")} bytes)` : "";
  return `0x${Buffer.from(first).toString("hex")}${more}`;
};

function converterOf(type: string): Converter {
  if (isBinary(type)) return binary;
  if (type === "Float32" || type === "Float64") return float;
  const write = writtenAs(type);
  return write === undefined ? numbersAsTexts : written(write);
}

export function convertersOf(columns: readonly HeadColumn[]): readonly Converter[] {
  return columns.map(({ type }) => converterOf(type));
}

/** The places among `columns` whose long values stay the text they came as: not those of binary values. */
export function placesOfText(columns: readonly HeadColumn[], places: ReadonlySet<number>): ReadonlySet<number> {
  return new Set([...places].filter((place) => !isBinary(columns[place]?.type ?? "")));
}

export function columnsOf(columns: readonly HeadColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map(({ type }, at) => ({ name: names[at] as string, type }));
}
