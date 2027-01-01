/**
 * An answer as the client hands it on, and the JSON of the table service as the package reads it. Its bytes are bounded
 * as they stream; here is counted what those bytes turn into, since a parse of millions of small values holds the
 * process's one thread and takes many times the text's size in memory.
 */
import { jsonSize, parseChangesNumber, quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { AzureError, notAzure } from "./errors";

export interface Answer {
  /** The headers the package asks for, by their names in small letters; one that came twice has both values. */
  readonly headers: ReadonlyMap<string, string>;
  /** Whether a header was cut or left out because it, or all of them, were too long. */
  readonly headersCut: boolean;
  /** The body of an answer about blobs or queues. */
  readonly bytes: Buffer;
  /** The body of an answer about tables. */
  readonly text: string;
}

/** The most values, members and lists together, one answer may hold. */
const PARTS_MAX = 1_000_000;
/** The deepest nesting read: an entity holds no list and no member of its own. */
const DEPTH_MAX = 16;
/** The most members of one object: an entity has at most 255 properties, each with a second member for its type. */
const MEMBERS_MAX = 2_048;

const TOO_MANY_PARTS = `The answer holds more than ${PARTS_MAX.toLocaleString("en-US")} values, the most one request may take. Set a smaller limit, or name the properties in select.`;

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The objects an answer of the table service lists. A whole number a double would round is the text of its digits. */
export function listedObjects(text: string): readonly JsonObject[] {
  const { over } = jsonSize(text, { parts: PARTS_MAX, depth: DEPTH_MAX });
  if (over === "parts") throw new AzureError("byte-budget-refusal", TOO_MANY_PARTS);
  if (over !== undefined) throw notAzure("table");
  let root: unknown;
  try {
    root = JSON.parse(parseChangesNumber(text) ? quoteUnsafeIntegers(text) : text);
  } catch {
    throw notAzure("table");
  }
  const list = isObject(root) ? root.value : undefined;
  if (!Array.isArray(list) || !list.every(isObject)) throw notAzure("table");
  // What is made of each member holds many times its text, so an object of hundreds of thousands goes no further.
  if (list.some((each) => Object.keys(each).length > MEMBERS_MAX)) throw notAzure("table");
  return list;
}
