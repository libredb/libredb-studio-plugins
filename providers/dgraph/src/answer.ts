/** An answer of Dgraph as the package reads it: a parse that keeps every digit, and the members of what was parsed. */
import { isRawNumber, jsonSize, parseExact } from "@libredb/provider-sdk/values";
import { DgraphError, notDgraph } from "./errors";

/** The most values, members and lists together, and the deepest nesting, of an answer that is read whole. */
const MAX_PARTS = 1_000_000;
const MAX_DEPTH = 128;
const TOO_LARGE = "The answer holds more than 1,000,000 values, the most this provider reads at once.";

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a kept number is not, though JavaScript holds it as one. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The member `name` of `value` where it has one of its own. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The parse of `text`, a number a double would change as its digits. */
export function jsonOf(text: string): unknown {
  try {
    return parseExact(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw notDgraph();
  }
}

/** The parse of a whole answer, which is held to what a parse may take first. */
export function wholeJsonOf(text: string): unknown {
  const { over } = jsonSize(text, { parts: MAX_PARTS, depth: MAX_DEPTH });
  if (over === "parts") throw new DgraphError("byte-budget-refusal", TOO_LARGE);
  if (over !== undefined) throw notDgraph();
  return jsonOf(text);
}
