/**
 * An answer's text as the package reads it: what it may cost before it is parsed, and the parse. Its bytes are bounded
 * as they stream; here is counted what those bytes turn into, since a parse of millions of small values holds the
 * process's one thread and takes many times the text's size in memory.
 */
import { jsonSize, parseChangesNumber, quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { GraylogError, notGraylog } from "./errors";

/** The most values, members and lists together, one answer may hold. */
const ANSWER_MAX_PARTS = 1_000_000;

/** The deepest nesting read. */
const ANSWER_MAX_DEPTH = 32;

const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of Graylog does.`;

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The value of an answer's `text`, a whole number that a double would round as the text of its digits. `askForLess` is
 * what makes the answer smaller, which a refusal ends with.
 */
export function parseAnswer(text: string, askForLess = ""): unknown {
  const { over } = jsonSize(text, { parts: ANSWER_MAX_PARTS, depth: ANSWER_MAX_DEPTH });
  if (over === "parts") throw new GraylogError("byte-budget-refusal", `${TOO_MANY_PARTS}${askForLess}`);
  // Fewer messages would nest as deep, so this one is not asked again for less.
  if (over !== undefined) throw new GraylogError("connection", TOO_DEEP);
  try {
    return JSON.parse(parseChangesNumber(text) ? quoteUnsafeIntegers(text) : text);
  } catch {
    throw notGraylog();
  }
}

/** The list the server means: it leaves an empty one out, or writes null for it. */
export function listOf(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw notGraylog();
  return value;
}

export function objectsOf(value: unknown): readonly JsonObject[] {
  const list = listOf(value);
  if (!list.every(isObject)) throw notGraylog();
  return list;
}
