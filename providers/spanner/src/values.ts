/**
 * What a value of a result becomes. A number that a JavaScript number cannot hold keeps every digit: an INT64 beyond
 * the safe integers is a bigint, and NUMERIC, the times and JSON stay the text Spanner sent. A value of a form its
 * type does not send stays as it was sent, so no value fails a read.
 */
import { compactRecord } from "@libredb/provider-sdk/values";
import type { Dialect } from "./connection-options";
import type { SpannerField, SpannerType, WireValue } from "./part-decoder";

const INTEGER = /^-?\d{1,19}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function integer(text: string): unknown {
  if (!INTEGER.test(text)) return text;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : BigInt(text);
}

function bytes(text: string): unknown {
  return text.length % 4 === 0 && BASE64.test(text) ? new Uint8Array(Buffer.from(text, "base64")) : text;
}

/** Whether each field of a struct has a name of its own, so the struct can be an object. */
function isNamed(fields: readonly SpannerField[]): boolean {
  return fields.every(({ name }) => name !== "") && new Set(fields.map(({ name }) => name)).size === fields.length;
}

function struct(fields: readonly SpannerField[], values: readonly WireValue[]): unknown {
  if (fields.length !== values.length) return values;
  const pairs = fields.map(({ name, type }, at) => [name, valueOf(type, values[at] as WireValue)] as const);
  // Made from pairs, so a field called __proto__ is a member like any other.
  return isNamed(fields) ? compactRecord(pairs) : pairs;
}

/**
 * `value` as it is shown. A list becomes its own answer, item by item, so a long one of structs never stands in memory
 * twice: whoever hands a value over reads it no more.
 */
export function valueOf(type: SpannerType, value: WireValue): unknown {
  if (typeof value === "string") {
    if (type.code === "INT64") return integer(value);
    return type.code === "BYTES" ? bytes(value) : value;
  }
  if (!Array.isArray(value)) return value;
  const { element, fields } = type;
  if (type.code === "ARRAY" && element !== undefined) {
    const shown: unknown[] = value;
    for (let at = 0; at < value.length; at += 1) shown[at] = valueOf(element, value[at] as WireValue);
    return shown;
  }
  if (type.code === "STRUCT" && fields !== undefined) return struct(fields, value);
  return value;
}

/** PostgreSQL's words for the types its dialect has. */
const PG_WORDS: ReadonlyMap<string, string> = new Map([
  ["INT64", "bigint"],
  ["FLOAT64", "double precision"],
  ["FLOAT32", "real"],
  ["STRING", "character varying"],
  ["BYTES", "bytea"],
  ["TIMESTAMP", "timestamp with time zone"],
  ["BOOL", "boolean"],
  ["DATE", "date"],
  ["UUID", "uuid"],
  ["INTERVAL", "interval"],
  ["NUMERIC", "numeric"],
  ["JSON", "jsonb"],
  ["PG_NUMERIC", "numeric"],
  ["PG_JSONB", "jsonb"],
  ["PG_OID", "oid"],
]);
/** The longest type shown, since a struct can hold ten thousand fields. */
const MAX_WORDS = 1_000;

function wordsOf(type: SpannerType, dialect: Dialect, room: number): string {
  const { code, annotation, element, fields, protoName } = type;
  if (room <= 0) return "...";
  if (code === "ARRAY" && element !== undefined) {
    const inner = wordsOf(element, dialect, room - 7);
    return dialect === "p" ? `${inner}[]` : `ARRAY<${inner}>`;
  }
  if (code === "STRUCT" && fields !== undefined) {
    let said = "";
    for (const { name, type: of } of fields) {
      if (said.length > room) return `STRUCT<${said}, ...>`;
      const one = wordsOf(of, dialect, room - said.length - name.length);
      said += `${said === "" ? "" : ", "}${name === "" ? one : `${name} ${one}`}`;
    }
    return `STRUCT<${said}>`;
  }
  if ((code === "PROTO" || code === "ENUM") && protoName !== undefined) return `${code}<${protoName}>`;
  return dialect === "p" ? (PG_WORDS.get(annotation ?? code) ?? PG_WORDS.get(code) ?? code) : code;
}

/** A type as its dialect writes it. */
export function typeWords(type: SpannerType, dialect: Dialect): string {
  const words = wordsOf(type, dialect, MAX_WORDS);
  return words.length > 2 * MAX_WORDS ? `${words.slice(0, MAX_WORDS)}...` : words;
}
