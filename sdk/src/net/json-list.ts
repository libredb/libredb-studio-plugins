/**
 * A JSON object's text read as it arrives: the elements of its one large list as soon as they ended, and the rest of
 * the object apart from them. A server that answers a result as one JSON object with the rows in a list is read a part
 * at a time this way (`AnswerParts`), so neither the text nor what it parses to ever stands in memory whole.
 *
 * It finds where an element ends, which takes no more than counting brackets outside strings, and leaves the reading of
 * it to the caller's JSON parser. That parser is also what finds a text that is not JSON: whatever is wrong with it is
 * wrong in an element or in the rest, but for a stray comma between two elements, which is passed over.
 */

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

const isSpace = (byte: number): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** A JSON object's text on its way, read by `jsonListReader`. */
export interface JsonListReader {
  /**
   * Takes the bytes that follow the ones before, and answers the elements that ended in them as they stand in the text,
   * with the commas between them, or "" where none did: in brackets it is a JSON list.
   */
  take(part: Buffer): string;
  /** The object up to its list, with an empty list there: a JSON text once the list began, null before that. */
  head(): string | null;
  /** The object with an empty list: a JSON text once it ended, null before that and of a text that is no object. */
  end(): string | null;
  /** The bytes it holds: the element that has not ended and the object without its elements. The caller bounds them. */
  readonly held: number;
}

/** The reader of an object whose member `name`, ASCII and written without escapes, is the list. */
export function jsonListReader(name: string): JsonListReader {
  /** The object without its elements, and how many of these pieces came before its list. */
  const rest: Buffer[] = [];
  let headPieces = 0;
  /** The element that has not ended. */
  let element: Buffer[] = [];
  let held = 0;

  let place: "before" | "inside" | "after" = "before";
  let state: "unread" | "open" | "ended" | "no-object" = "unread";
  let depth = 0;
  let inString = false;
  let escaped = false;
  /** The string being read among the object's own members, and whether the value that comes is that of `name`. */
  let word = "";
  let named = false;

  const keep = (pieces: Buffer[], piece: Buffer): void => {
    if (piece.length === 0) return;
    pieces.push(piece);
    held += piece.length;
  };
  /** The text of the unfinished element and `piece`, which ends it, and nothing of it held any more. */
  const ended = (piece: Buffer): string => {
    for (const { length } of element) held -= length;
    const text = element.length === 0 ? piece : Buffer.concat([...element, piece]);
    element = [];
    return text.toString("utf8");
  };

  return {
    take(part) {
      let elements = "";
      /** Where what was not put away yet begins, and the last comma between two elements after it. */
      let from = 0;
      let comma = -1;
      let at = 0;
      while (at < part.length) {
        if (inString) {
          if (escaped) {
            escaped = false;
            at += 1;
            continue;
          }
          const start = at;
          while (at < part.length && part[at] !== QUOTE && part[at] !== BACKSLASH) at += 1;
          if (depth === 1 && word.length <= name.length) word += part.toString("latin1", start, at);
          if (at === part.length) break;
          if (part[at] === BACKSLASH) {
            escaped = true;
            word += "\\";
          } else inString = false;
          at += 1;
          continue;
        }
        const byte = part[at]!;
        if (depth === 0) {
          if (state === "unread" && byte === OBJECT_OPENS) {
            state = "open";
            depth = 1;
          } else if (!isSpace(byte)) {
            state = "no-object";
            break;
          }
          at += 1;
          continue;
        }
        switch (byte) {
          case QUOTE:
            inString = true;
            word = "";
            break;
          case LIST_OPENS:
          case OBJECT_OPENS:
            if (depth === 1 && named && place === "before" && byte === LIST_OPENS) {
              keep(rest, part.subarray(from, at + 1));
              headPieces = rest.length;
              from = at + 1;
              place = "inside";
            }
            depth += 1;
            break;
          case LIST_CLOSES:
          case OBJECT_CLOSES:
            depth -= 1;
            if (depth === 1 && place === "inside") {
              const last = ended(part.subarray(from, at));
              elements = last.trim() === "" ? "" : last;
              from = at;
              place = "after";
            } else if (depth === 0) state = "ended";
            break;
          case COMMA:
            if (depth === 1) named = false;
            else if (depth === 2 && place === "inside") comma = at;
            break;
          case COLON:
            if (depth === 1) named = word === name;
            break;
        }
        at += 1;
      }
      if (place !== "inside") {
        keep(rest, part.subarray(from));
        return elements;
      }
      if (comma !== -1) {
        elements = ended(part.subarray(from, comma));
        from = comma + 1;
      }
      keep(element, part.subarray(from));
      return elements;
    },
    head: () => (headPieces === 0 ? null : `${Buffer.concat(rest.slice(0, headPieces)).toString("utf8")}]}`),
    end: () => (state === "ended" ? Buffer.concat(rest).toString("utf8") : null),
    get held() {
      return held;
    },
  };
}
