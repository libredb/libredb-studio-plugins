/**
 * A member of a record as a cell. A number a double would change becomes the text of its digits, and the bytes of a
 * picture or a document their size; every other value is shown as it was sent.
 */
import { formatBytes, numbersAsTexts } from "@libredb/provider-sdk/values";
import { isObject, isRawNumber, type JsonObject, textOf } from "./answer";

export interface Cell {
  readonly value: unknown;
  /** The member's own text, where its value shows a number as a text. */
  readonly text?: string;
}

export function cellOf(member: unknown): Cell {
  const value = numbersAsTexts(member);
  return value === member || isRawNumber(member) ? { value } : { value, text: JSON.stringify(member) };
}

/** The longest base64 that is shown. */
const MAX_BASE64 = 1_024;
/** The members the standard writes bytes in, `valueBase64Binary` among them. */
const OF_BYTES = /^data$|Base64Binary$/;
const BASE64 = /^[A-Za-z0-9+/=\s]+$/;

function bytesShown(name: string, value: unknown): unknown {
  if (typeof value !== "string" || value.length <= MAX_BASE64 || !OF_BYTES.test(name) || !BASE64.test(value)) {
    return withoutBytes(value);
  }
  return `(base64, ${formatBytes(Buffer.byteLength(value, "base64"))})`;
}

/** `value` with the size of its bytes in the place of long ones, and itself where it has none. */
function withoutBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    const members = value.map(withoutBytes);
    return members.some((member, at) => member !== value[at]) ? members : value;
  }
  if (!isObject(value)) return value;
  const members = Object.entries(value).map(([name, member]) => [name, bytesShown(name, member)] as const);
  return members.some(([name, member]) => member !== value[name]) ? Object.fromEntries(members) : value;
}

/** What is shown of `narrative`, the text of a record for a browser, or undefined where it is none. */
export function narrativeShown(narrative: unknown): string | undefined {
  const div = textOf(narrative, "div");
  const isPlain = isObject(narrative) && Object.keys(narrative).every((name) => name === "div" || name === "status");
  return div === undefined || !isPlain ? undefined : `(narrative, ${div.length.toLocaleString("en-US")} characters)`;
}

/** The elements of `record` with their bytes as their size. */
export const elementsOf = (record: JsonObject): JsonObject => withoutBytes(record) as JsonObject;
