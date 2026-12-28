/**
 * An attribute value of the API as a cell: `{"S": "text"}` and its kin, each a type's name over the value.
 *
 * A number travels as a text of up to 38 digits. It becomes a number where a double keeps every digit and stays its
 * text otherwise. A map and a list become one document, whose text is written with the numbers' own digits; where the
 * parse of that text changes one, the text goes with the cell, for Studio to show and export.
 */
import { doubleKeepsDigits, parseChangesNumber } from "@libredb/provider-sdk/values";
import { DynamodbError } from "./errors";

export interface Cell {
  readonly value: unknown;
  /** The document's own text, where its value lost digits. */
  readonly text?: string;
}

const NOT_BASE64 = "The server answered a binary value that is not base64.";
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** A type's name is quoted only in a form that can be one, since the rest of an answer is somebody's data. */
function unknownType(name: string | undefined): DynamodbError {
  const shown = name !== undefined && /^[A-Z]{1,8}$/.test(name) ? `: ${name}` : "";
  return new DynamodbError("query", `The server answered a value of a type this package does not know${shown}.`);
}

/** The bytes of a base64 text. `Buffer.from` skips what is no base64, so bytes that spell another text are not its own. */
function bytesOf(base64: string): Buffer {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw new DynamodbError("query", NOT_BASE64);
  return bytes;
}

/** A binary inside a document or a set, which stays the text it travelled as. */
function base64Text(base64: string): string {
  bytesOf(base64);
  return JSON.stringify(base64);
}

/** The one type of a value, and what stands under it. */
function typed(wire: unknown): readonly [string, unknown] {
  const entries = typeof wire === "object" && wire !== null ? Object.entries(wire) : [];
  const [entry] = entries;
  if (entry === undefined || entries.length > 1) throw unknownType(undefined);
  return entry;
}

const isTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const isMap = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function numberOf(digits: string): number | string {
  return JSON_NUMBER.test(digits) && doubleKeepsDigits(digits) ? Number(digits) : digits;
}

/** A value inside a document as JSON text: a number in its own digits, a binary as its base64 text. */
function documentText(wire: unknown): string {
  const [type, value] = typed(wire);
  if (type === "S" && typeof value === "string") return JSON.stringify(value);
  if (type === "B" && typeof value === "string") return base64Text(value);
  if (type === "N" && typeof value === "string") return JSON_NUMBER.test(value) ? value : JSON.stringify(value);
  if (type === "BOOL") return String(booleanOf(value));
  if (type === "NULL") return "null";
  if (type === "SS" && isTexts(value)) return JSON.stringify(value);
  if (type === "BS" && isTexts(value)) return `[${value.map(base64Text).join(",")}]`;
  if (type === "NS" && isTexts(value)) return `[${value.map((each) => documentText({ N: each })).join(",")}]`;
  if (type === "L" && Array.isArray(value)) return `[${value.map(documentText).join(",")}]`;
  if (type === "M" && isMap(value)) {
    const members = Object.entries(value).map(([name, member]) => `${JSON.stringify(name)}:${documentText(member)}`);
    return `{${members.join(",")}}`;
  }
  throw unknownType(type);
}

/** Alternator answers the attributes of its own system tables as the texts "true" and "false". */
function booleanOf(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "false") return value === "true";
  throw unknownType("BOOL");
}

export function cellOf(wire: unknown): Cell {
  const [type, value] = typed(wire);
  if (type === "S" && typeof value === "string") return { value };
  if (type === "N" && typeof value === "string") return { value: numberOf(value) };
  if (type === "B" && typeof value === "string") return { value: bytesOf(value) };
  if (type === "NS" && isTexts(value)) return { value: value.map(numberOf) };
  const text = documentText(wire);
  // The parse makes each member the document's own, one named like the prototype too.
  const parsed: unknown = JSON.parse(text);
  return (type === "M" || type === "L") && parseChangesNumber(text) ? { value: parsed, text } : { value: parsed };
}
