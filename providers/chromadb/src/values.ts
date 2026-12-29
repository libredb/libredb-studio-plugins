/**
 * A value of a record as a cell. Chroma keeps whole numbers of 64 bits, so one a double would change becomes the text of
 * its digits, and a list that holds one goes with its own text, for Studio to show and export. A value of a shape this
 * package does not know is shown as it was sent.
 */
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { isRawNumber } from "./answer";

export interface Cell {
  readonly value: unknown;
  /** The value's own text, where its value shows a number as a text. */
  readonly text?: string;
}

/** Whether `value`, whose depth its parse bounded, holds a kept number. */
function holdsRawNumber(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  return isRawNumber(value) || Object.values(value).some(holdsRawNumber);
}

export function cellOf(value: unknown): Cell {
  if (isRawNumber(value)) return { value: value.rawJSON };
  if (!holdsRawNumber(value)) return { value };
  const text = JSON.stringify(value);
  return { value: JSON.parse(quoteUnsafeIntegers(text)) as unknown, text };
}
