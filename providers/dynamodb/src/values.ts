/**
 * An attribute value of the API as a cell: `{"S": "text"}` and its kin, each a type's name over the value.
 *
 * A number travels as a text of up to 38 digits. It becomes a number where a double keeps every digit and stays its
 * text otherwise. A map and a list become one document, whose text is written with the numbers' own digits; where the
 * parse of that text changes one, the text goes with the cell, for Studio to show and export.
 */
import { doubleKeepsDigits, parseChangesNumber } from "@libredb/provider-sdk/values";
import { DynamodbError } from "./errors";
import { shownSentence } from "./shown";

export interface Cell {
  readonly value: unknown;
  /** The document's own text, where its value lost digits. */
  readonly text?: string;
}

const MAX_NAME_SHOWN = 64;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Whether `value`, whose depth its parse bounded, is or holds a JSON number. */
export function holdsNumber(value: unknown): boolean {
  if (typeof value === "number") return true;
  return typeof value === "object" && value !== null && Object.values(value).some(holdsNumber);
}

/**
 * A value whose type or shape the API does not have as the JSON the server sent, since a server keeps such a value and
 * it must not end the read of its table. One with a bare number is refused: the answer's parse may have rounded it.
 */
function asSent(wire: unknown, attribute: string): string {
  if (!holdsNumber(wire)) return JSON.stringify(wire);
  const name = shownSentence(attribute.slice(0, MAX_NAME_SHOWN));
  throw new DynamodbError(
    "query",
    `The attribute ${name} holds a number that the server did not write as a text, so digits of it may be lost. Name the other attributes in ProjectionExpression, or in the SELECT list.`,
  );
}

/**
 * The bytes of a base64 text, or the text itself where it is not their one spelling: `Buffer.from` skips what is no
 * base64, so its bytes would not be the value's, and one odd value must not end the read of its table.
 */
function binaryOf(base64: string): Buffer | string {
  const bytes = Buffer.from(base64, "base64");
  return bytes.toString("base64") === base64 ? bytes : base64;
}

/** The one type of a value and what stands under it, or no type's name where it does not have one. */
function typed(wire: unknown): readonly [string, unknown] {
  const entries = typeof wire === "object" && wire !== null ? Object.entries(wire) : [];
  const [entry] = entries;
  return entry === undefined || entries.length > 1 ? ["", undefined] : entry;
}

const isTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const isMap = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function numberOf(digits: string): number | string {
  return JSON_NUMBER.test(digits) && doubleKeepsDigits(digits) ? Number(digits) : digits;
}

/** A value inside a document as JSON text: a number in its own digits, a binary as the text it travelled as. */
function documentText(wire: unknown, attribute: string): string {
  const [type, value] = typed(wire);
  if ((type === "S" || type === "B") && typeof value === "string") return JSON.stringify(value);
  if (type === "N" && typeof value === "string") return JSON_NUMBER.test(value) ? value : JSON.stringify(value);
  // Alternator answers the attributes of its own system tables as the texts "true" and "false".
  if (type === "BOOL" && (typeof value === "boolean" || value === "true" || value === "false")) return String(value);
  if (type === "NULL") return "null";
  if ((type === "SS" || type === "BS") && isTexts(value)) return JSON.stringify(value);
  if (type === "NS" && isTexts(value))
    return `[${value.map((each) => documentText({ N: each }, attribute)).join(",")}]`;
  if (type === "L" && Array.isArray(value)) return `[${value.map((each) => documentText(each, attribute)).join(",")}]`;
  if (type === "M" && isMap(value)) {
    const members = Object.entries(value).map(
      ([name, member]) => `${JSON.stringify(name)}:${documentText(member, attribute)}`,
    );
    return `{${members.join(",")}}`;
  }
  return asSent(wire, attribute);
}

/** `wire` as the cell of the attribute named `attribute`. */
export function cellOf(wire: unknown, attribute: string): Cell {
  const [type, value] = typed(wire);
  if (type === "S" && typeof value === "string") return { value };
  if (type === "N" && typeof value === "string") return { value: numberOf(value) };
  if (type === "B" && typeof value === "string") return { value: binaryOf(value) };
  if (type === "NS" && isTexts(value)) return { value: value.map(numberOf) };
  const text = documentText(wire, attribute);
  // The parse makes each member the document's own, one named like the prototype too.
  const parsed: unknown = JSON.parse(text);
  return (type === "M" || type === "L") && parseChangesNumber(text) ? { value: parsed, text } : { value: parsed };
}
