/**
 * A member of a document as a cell. Solr writes a date, a binary, a range and a number that is none as texts, and they
 * stay the texts it wrote; a 64-bit number a double would change becomes the text of its digits. A value of a shape
 * this package does not know is shown as it was sent.
 */
import { isRawNumber } from "./answer";

export interface Cell {
  readonly value: unknown;
  /** The document's own text, where its value shows a number as a text. */
  readonly text?: string;
}

/** `value` with each kept number as the text of its digits, or `value` itself where it holds none. */
function withDigits(value: unknown): unknown {
  if (isRawNumber(value)) return value.rawJSON;
  if (typeof value !== "object" || value === null) return value;
  let changed = false;
  const members = Object.entries(value).map(([name, member]): [string, unknown] => {
    const shown = withDigits(member);
    changed ||= shown !== member;
    return [name, shown];
  });
  if (!changed) return value;
  // `fromEntries` defines each member, so one named like the prototype is a member too.
  return Array.isArray(value) ? members.map(([, member]) => member) : Object.fromEntries(members);
}

export function cellOf(member: unknown): Cell {
  const value = withDigits(member);
  return value === member || isRawNumber(member) ? { value } : { value, text: JSON.stringify(member) };
}
