/**
 * What an answer may cost before it is parsed. Its bytes are bounded as they stream; this counts what those bytes turn
 * into, since a parse of millions of small values holds the process's one thread and takes many times the text's size
 * in memory.
 */

/** The most values, members and lists together, one answer may hold: 50,000 cells with their formats take a third. */
const ANSWER_MAX_PARTS = 3_000_000;

/** The deepest nesting read: a cell's error stands ten levels down, and a cell's text is a string, whatever it holds. */
const ANSWER_MAX_DEPTH = 32;

const QUOTE = 0x22;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;

const opens = (code: number) => code === 0x5b || code === 0x7b;
const closes = (code: number) => code === 0x5d || code === 0x7d;

/** Index just past the JSON string that starts at `start`, or the end of the text. */
function pastString(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end + 1;
  }
  return text.length;
}

/** Why the JSON `text` is not parsed: it holds too many parts, or is nested too deep; null where it may be parsed. */
export function refusesParse(
  text: string,
  { maxParts = ANSWER_MAX_PARTS, maxDepth = ANSWER_MAX_DEPTH }: { maxParts?: number; maxDepth?: number } = {},
): "parts" | "depth" | null {
  let parts = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) index = pastString(text, index) - 1;
    else if (closes(code)) depth -= 1;
    else if (code === COMMA || opens(code)) {
      parts += 1;
      if (parts > maxParts) return "parts";
      if (opens(code) && (depth += 1) > maxDepth) return "depth";
    }
  }
  return null;
}
