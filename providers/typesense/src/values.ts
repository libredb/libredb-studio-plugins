/**
 * A member of a document as a cell. A whole number a double would change becomes the text of its digits; every other
 * value is shown as it was sent.
 */
import { numbersAsTexts } from "@libredb/provider-sdk/values";
import { isRawNumber } from "./answer";

export interface Cell {
  readonly value: unknown;
  /** The document's own text, where its value shows a number as a text. */
  readonly text?: string;
}

export function cellOf(member: unknown): Cell {
  const value = numbersAsTexts(member);
  return value === member || isRawNumber(member) ? { value } : { value, text: JSON.stringify(member) };
}
