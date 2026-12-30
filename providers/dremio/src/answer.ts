/**
 * An answer's text as the package reads it. The answers of the catalog and of a job are parsed, once their parts are
 * counted: a parse of millions of small values holds the process's one thread and takes many times the text in memory.
 *
 * A part of a result is not parsed. `membersOf` and `itemsOf` find where each value begins and ends, so a row waits as
 * the text the server sent, a number keeps every digit, and a list or an object is shown as it was written.
 */

/** The most values, members and lists together, one answer may hold. */
export const ANSWER_MAX_PARTS = 1_000_000;

/** The deepest nesting read. */
export const ANSWER_MAX_DEPTH = 64;

/** The most columns of a result or a table, which is Dremio's own limit. */
export const MAX_COLUMNS = 6_400;

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
const LIST_OPENS = 0x5b;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

const opens = (code: number): boolean => code === LIST_OPENS || code === OBJECT_OPENS;
const closes = (code: number): boolean => code === LIST_CLOSES || code === OBJECT_CLOSES;
const isSpace = (code: number): boolean => code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;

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

/** What is wrong with a text that is not the JSON it should be. */
export class NotJson extends Error {}

/** A value's place in the text it stands in. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

function pastSpace(text: string, at: number): number {
  let index = at;
  while (isSpace(text.charCodeAt(index))) index += 1;
  return index;
}

/** Index just past the value that starts at `start`. What stands in a list or an object is not judged. */
function pastValue(text: string, start: number): number {
  const first = text.charCodeAt(start);
  if (first === QUOTE) {
    const end = pastString(text, start);
    if (end - start < 2 || text.charCodeAt(end - 1) !== QUOTE) throw new NotJson();
    return end;
  }
  let index = start;
  if (!opens(first)) {
    for (; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code === COMMA || code === COLON || code === QUOTE || opens(code) || closes(code) || isSpace(code)) break;
    }
    if (index === start) throw new NotJson();
    return index;
  }
  let depth = 0;
  for (; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) index = pastString(text, index) - 1;
    else if (opens(code)) depth += 1;
    else if (closes(code) && (depth -= 1) === 0) return index + 1;
  }
  throw new NotJson();
}

/** The parts between the brackets at both ends of `span`, each read by `read` from where it begins. */
function* partsOf<Part>(
  text: string,
  { start, end }: Span,
  closing: number,
  read: (at: number) => { readonly part: Part; readonly end: number },
): Generator<Part> {
  let at = pastSpace(text, start + 1);
  if (text.charCodeAt(end - 1) !== closing) throw new NotJson();
  if (at === end - 1) return;
  for (;;) {
    const { part, end: behind } = read(at);
    yield part;
    at = pastSpace(text, behind);
    if (at === end - 1) return;
    if (at > end - 1 || text.charCodeAt(at) !== COMMA) throw new NotJson();
    at = pastSpace(text, at + 1);
  }
}

/** The one value `text` holds. */
export function valueOf(text: string): Span {
  const start = pastSpace(text, 0);
  const end = pastValue(text, start);
  if (pastSpace(text, end) !== text.length) throw new NotJson();
  return { start, end };
}

/** The items of the list at `span`. */
export function itemsOf(text: string, span: Span): Generator<Span> {
  if (text.charCodeAt(span.start) !== LIST_OPENS) throw new NotJson();
  return partsOf(text, span, LIST_CLOSES, (start) => {
    const end = pastValue(text, start);
    return { part: { start, end }, end };
  });
}

/** The name the string at `span` writes, or the text it is. */
export function stringAt(text: string, { start, end }: Span): string {
  const inside = text.slice(start + 1, end - 1);
  // JSON wants these escaped, so one as itself is no JSON.
  if (!/[\\\x00-\x1f]/.test(inside)) return inside;
  try {
    return JSON.parse(text.slice(start, end)) as string;
  } catch {
    throw new NotJson();
  }
}

/** The members of the object at `span`: each name with the place of its value. */
export function membersOf(text: string, span: Span): Generator<readonly [name: string, value: Span]> {
  if (text.charCodeAt(span.start) !== OBJECT_OPENS) throw new NotJson();
  return partsOf(text, span, OBJECT_CLOSES, (at) => {
    if (text.charCodeAt(at) !== QUOTE) throw new NotJson();
    const behind = pastValue(text, at);
    const colon = pastSpace(text, behind);
    if (text.charCodeAt(colon) !== COLON) throw new NotJson();
    const start = pastSpace(text, colon + 1);
    const end = pastValue(text, start);
    return { part: [stringAt(text, { start: at, end: behind }), { start, end }] as const, end };
  });
}
