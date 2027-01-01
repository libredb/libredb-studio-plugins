/**
 * An answer's text as the package reads it: what it may cost before it is parsed, and the parse. Its bytes are bounded
 * as they stream; here is counted what those bytes turn into, since a parse of millions of small values holds the
 * process's one thread and takes many times the text's size in memory.
 *
 * A number a double would change is kept as its literal, and a cell shows it as the text of its digits.
 */
import { isRawNumber, jsonSize, parseExact } from "@libredb/provider-sdk/values";
import { BOUNDS, counted } from "./bounds";
import { ActivemqError, notBridge } from "./errors";

const TOO_MANY_PARTS = `The answer holds more than ${counted(BOUNDS.answerParts)} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${BOUNDS.answerDepth} levels, which no answer of the broker does.`;

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The value of an answer's `text`. `askForLess` is what makes the answer smaller, which a refusal ends with. */
export function parseAnswer(text: string, askForLess = ""): unknown {
  const { over } = jsonSize(text, { parts: BOUNDS.answerParts, depth: BOUNDS.answerDepth });
  if (over === "parts") throw new ActivemqError("byte-budget-refusal", `${TOO_MANY_PARTS}${askForLess}`);
  if (over !== undefined) throw new ActivemqError("connection", TOO_DEEP);
  try {
    return parseExact(text);
  } catch {
    throw notBridge();
  }
}

export function objectOf(value: unknown): JsonObject {
  if (!isObject(value)) throw notBridge();
  return value;
}

export function objectsOf(value: unknown): readonly JsonObject[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw notBridge();
  return value;
}
