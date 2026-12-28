/**
 * A target's values as the package keeps them: JSON whose numbers are the literals the target wrote.
 *
 * `JSON.parse` rounds a 64-bit integer and rewrites `1.10` as `1.1` without a word, so each number is kept as the
 * runtime's raw JSON text (`JSON.rawJSON`), which `JSON.stringify` writes back unchanged. No number of a target passes
 * through a JavaScript number but the two wire types that are one, float and double.
 */
import type { Budget } from "./budget";
import { MAX_JSON_DEPTH } from "./constants";

/** A number as its literal. */
export interface RawNumber {
  readonly rawJSON: string;
}

export type JsonObject = { [name: string]: JsonValue };
export type JsonValue = null | boolean | string | RawNumber | JsonValue[] | JsonObject;

/** One node's value: the gNMI type that carried it, and what it held unless the type is one the package cannot read into. */
export interface NodeValue {
  readonly type: string;
  /** Absent for a value whose inside has no node names to check: command-line text and packed messages. */
  readonly json?: JsonValue;
}

/** An answer that is not what gNMI says it must be; the sentence names what was wrong and no value. */
export class MalformedAnswer extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedAnswer";
  }
}

/** The two members of the runtime's `JSON` that the TypeScript library does not declare yet. */
const EXACT = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  isRawJSON(value: unknown): value is RawNumber;
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { readonly source?: string }) => unknown,
  ): unknown;
};

export function isNumber(value: unknown): value is RawNumber {
  return EXACT.isRawJSON(value);
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isNumber(value);
}

/** Whether a value is a list's entries: an array that holds objects and nothing else, at least one. */
export function isEntryList(value: JsonValue | undefined): value is JsonObject[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isObject(item));
}

/**
 * Refuses a text that nests past the bound, before the recursive parser sees it, and spends a part for each value it
 * may hold: one, one more after every comma and one in every object or array. A parser that stops at an error has
 * built no more than that.
 */
function checkJson(text: string, budget: Budget): void {
  let depth = 0;
  let values = 1;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      index++;
      while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
    } else if (character === "{" || character === "[") {
      values++;
      if (++depth > MAX_JSON_DEPTH) {
        throw new MalformedAnswer(`it holds JSON nested deeper than ${MAX_JSON_DEPTH} levels`);
      }
    } else if (character === "}" || character === "]") depth--;
    else if (character === ",") values++;
  }
  budget.spend(values);
}

/** The JSON a target sent, its numbers exact. */
export function parseTargetJson(bytes: Uint8Array, budget: Budget): JsonValue {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MalformedAnswer("it holds a JSON value that is not UTF-8 text");
  }
  checkJson(text, budget);
  try {
    return EXACT.parse(text, (_key, value, context) =>
      typeof value === "number" ? EXACT.rawJSON(context.source as string) : value,
    ) as JsonValue;
  } catch {
    // The parser's own message quotes the text, which is the device's data.
    throw new MalformedAnswer("it holds a JSON value that does not parse");
  }
}

/** `value` as JSON.stringify indents it by two, or its start alone, longer than `limit`, where it is longer than that. */
export function jsonText(value: JsonValue, limit: number): string {
  const pieces: string[] = [];
  let length = 0;
  const put = (piece: string): void => {
    pieces.push(piece);
    length += piece.length;
  };
  const write = (one: JsonValue, indent: string): void => {
    const list = Array.isArray(one);
    if (!list && !isObject(one)) {
      put(JSON.stringify(typeof one === "string" ? one.slice(0, limit + 1) : one));
      return;
    }
    const names = list ? undefined : Object.keys(one);
    const members = list ? one : Object.values(one);
    const [open, close] = list ? "[]" : "{}";
    const inner = `${indent}  `;
    for (let index = 0; index < members.length; index++) {
      if (length > limit) break;
      const name = names === undefined ? "" : `${JSON.stringify(names[index])}: `;
      put(`${index === 0 ? open : ","}\n${inner}${name}`);
      write(members[index] as JsonValue, inner);
    }
    put(members.length === 0 ? `${open}${close}` : `\n${indent}${close}`);
  };
  write(value, "");
  return pieces.join("");
}

function double(value: number): JsonValue {
  return Number.isFinite(value) ? EXACT.rawJSON(String(value)) : String(value);
}

/** A 32-bit float in the fewest digits that read back as the same float: 0.1, not the double 0.10000000149011612. */
function float(value: number): JsonValue {
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return double(short);
  }
  return double(Number.isFinite(value) ? Number(value.toPrecision(9)) : value);
}

/** gNMI's old decimal: a 64-bit integer and how many of its digits follow the point. */
function decimal(wire: { readonly digits: string; readonly precision: number }): JsonValue {
  const negative = wire.digits.startsWith("-");
  const digits = negative ? wire.digits.slice(1) : wire.digits;
  // YANG's decimal64 has at most 18 fraction digits; the field is a uint32, so an unchecked one could ask for 4 GB of zeros.
  if (wire.precision > 18) throw new MalformedAnswer("it holds a decimal value with more than 18 fraction digits");
  const padded = digits.padStart(wire.precision + 1, "0");
  const point = padded.length - wire.precision;
  const text = wire.precision === 0 ? padded : `${padded.slice(0, point)}.${padded.slice(point)}`;
  return EXACT.rawJSON(`${negative ? "-" : ""}${text}`);
}

/** gNMI's `TypedValue` as proto-loader decodes it: `value` names the member that was set. */
export interface WireValue {
  readonly value?: string;
  readonly [member: string]: unknown;
}

const JSON_MEMBERS: ReadonlySet<string> = new Set(["json_val", "json_ietf_val"]);
/** Values with text or packed bytes inside, where a secret has no node name to be known by. */
const SEALED_MEMBERS: ReadonlySet<string> = new Set(["ascii_val", "any_val", "proto_bytes"]);

function scalar(member: string, held: unknown): JsonValue {
  switch (member) {
    case "string_val":
      return held as string;
    case "bool_val":
      return held as boolean;
    case "int_val":
    case "uint_val":
      return EXACT.rawJSON(held as string);
    case "bytes_val":
      return Buffer.from(held as Uint8Array).toString("base64");
    case "double_val":
      return double(held as number);
    case "float_val":
      return float(held as number);
    case "decimal_val":
      return decimal(held as { digits: string; precision: number });
    default:
      throw new MalformedAnswer("it holds a value of a type gNMI 0.10 does not define");
  }
}

/** One wire value, read; its JSON spends from the budget of its answer. */
export function readValue(wire: WireValue | null | undefined, budget: Budget): NodeValue {
  const member = wire?.value;
  if (wire === null || wire === undefined || member === undefined) {
    throw new MalformedAnswer("it holds an update with no value");
  }
  const held = wire[member];
  const type = member.replace(/_val$/, "");
  if (SEALED_MEMBERS.has(member)) return { type };
  if (JSON_MEMBERS.has(member)) return { type, json: parseTargetJson(held as Uint8Array, budget) };
  if (member === "leaflist_val") {
    const elements = (held as { readonly element: readonly WireValue[] }).element;
    return { type, json: elements.map((element) => scalar(element.value ?? "", element[element.value ?? ""])) };
  }
  return { type, json: scalar(member, held) };
}

/** A value as one cell's text: a string as itself, a number as its literal, anything else as JSON. */
export function cellText(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}
