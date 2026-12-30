/**
 * What an answer may cost before it is parsed. Its bytes are bounded as they stream; this counts what those bytes turn
 * into, since a parse of millions of small values holds the process's one thread and takes many times the text's size
 * in memory.
 */
import { SalesforceError } from "./errors";

/** The most values, members and lists together, one answer may hold: 2,000 records of 500 fields are a third of it. */
export const ANSWER_MAX_PARTS = 3_000_000;

/** The deepest nesting read: a child query in a query and five parents above each nest fewer than twenty levels. */
const ANSWER_MAX_DEPTH = 200;

const QUOTE = 0x22;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;

const opens = (code: number) => code === 0x5b || code === 0x7b;
const closes = (code: number) => code === 0x5d || code === 0x7d;

/** Index just past the JSON string that starts at `start`, or the end of the text. */
export function pastString(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end + 1;
  }
  return text.length;
}

/** Why the JSON `text` is not parsed: it holds too many parts, or is nested too deep; null where it may be parsed. */
export function refusesParse(text: string): "parts" | "depth" | null {
  let parts = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) index = pastString(text, index) - 1;
    else if (closes(code)) depth -= 1;
    else if (code === COMMA || opens(code)) {
      parts += 1;
      if (parts > ANSWER_MAX_PARTS) return "parts";
      if (opens(code) && (depth += 1) > ANSWER_MAX_DEPTH) return "depth";
    }
  }
  return null;
}

const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take. Select fewer fields.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of Salesforce's does.`;

/** Throws for an answer that is not read, whatever reads it. */
export function requireReadable(text: string): void {
  const refused = refusesParse(text);
  if (refused === null) return;
  throw new SalesforceError("byte-budget-refusal", refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP);
}
