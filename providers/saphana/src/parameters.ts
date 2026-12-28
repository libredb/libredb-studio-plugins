/**
 * The values a statement is bound to. Each goes as text, whatever its placeholder's type is, and the server converts it,
 * so a number keeps every digit it was written with; bytes go as bytes.
 */
import { toCesu } from "./cesu";
import { encodeField, PART, type RequestPart } from "./codec";
import { type HanaError, refusedBeforeSend } from "./errors";

/** The most the values of one statement may come to. */
export const PARAMETERS_MAX_BYTES = 16 * 1024 * 1024;

const TEXT = 11;
const BINARY = 13;
/** This bit beside a type says that the value is NULL. */
const NULL = 0x80;

function refused(index: number, reason: string): HanaError {
  return refusedBeforeSend(`Parameter ${index + 1} ${reason}.`);
}

/** A moment as the server reads one, in UTC. */
function momentText(value: Date, index: number): string {
  if (Number.isNaN(value.getTime())) throw refused(index, "is a date that does not exist");
  const text = value.toISOString();
  if (text.length !== 24) throw refused(index, "is a date outside the years 1 to 9999");
  return `${text.slice(0, 10)} ${text.slice(11, 23)}0000`;
}

function textOf(value: unknown, index: number): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return momentText(value, index);
  if (typeof value !== "number") throw refused(index, "is neither a text, a number, a boolean, a date nor bytes");
  if (!Number.isFinite(value)) throw refused(index, "is not a finite number, which SAP HANA does not store");
  return String(value);
}

function encodeValue(value: unknown, index: number): Buffer {
  if (value === null || value === undefined) return Buffer.from([TEXT | NULL]);
  const binary = value instanceof Uint8Array;
  const bytes = binary ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : toCesu(textOf(value, index));
  return Buffer.concat([Buffer.from([binary ? BINARY : TEXT]), encodeField(bytes)]);
}

/** The part that carries `values`. @throws {HanaError} For a value of a kind that is not sent, or too much of them. */
export function parametersPart(values: readonly unknown[]): RequestPart {
  const body = Buffer.concat(values.map(encodeValue));
  if (body.length > PARAMETERS_MAX_BYTES) throw refusedBeforeSend("The parameters come to more than 16 MiB.");
  return { kind: PART.parameters, count: 1, body };
}
