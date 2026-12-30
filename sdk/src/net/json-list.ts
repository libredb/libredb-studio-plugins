/**
 * A JSON object's text read as it arrives: the elements of its one large list as soon as they ended, and the rest of
 * the object apart from them. A server that answers a result as one JSON object with the rows in a list is read a part
 * at a time this way (`AnswerParts`), so neither the text nor what it parses to ever stands in memory whole. One that
 * answers the list alone is read the same way, with nothing beside its elements.
 *
 * It finds where an element ends, which takes no more than counting brackets outside strings, and has a parser read it,
 * an element of many megabytes with few copies of it (json-elements.ts). That parser is also what finds a text that is
 * not JSON: whatever is wrong with it is wrong in what is read of the list or in the rest, wherever the text was cut.
 * Only the lists and objects of a row that has too many parts are shown as they came and not read (`textPlaces`).
 */
import { BATCH_MAX_BYTES } from "../calls/results";
import { giveBack, LONG_STRING_BYTES, readList } from "./json-elements";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

const isSpace = (byte: number): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** A JSON object's text on its way, read by `jsonListReader`. Of a list alone, what is said of the object is the list's. */
export interface JsonListReader {
  /**
   * Takes the bytes that follow the ones before, and answers the elements that ended in them, in their order: as the
   * parser reads them.
   *
   * @throws What the parser throws, and a SyntaxError where the list is no JSON. Nothing more is read then.
   */
  take(part: Buffer): unknown[];
  /** The object up to its list, with an empty list there: a JSON text once the list began, null before that. */
  head(): string | null;
  /** The object with an empty list: a JSON text once it ended, null before that and of a text that is another. */
  end(): string | null;
  /** The bytes that came of the element that has not ended. It holds them, so the caller bounds them. */
  readonly unfinished: number;
  /** The bytes that came of the object without its elements. It holds them to the end, so the caller bounds them too. */
  readonly rest: number;
  /**
   * The places in their rows of the lists and objects that were answered as the text they came as. An element that is a
   * list is a row, and that is what becomes of its lists and objects where they have too many parts (`staysText`).
   */
  readonly textPlaces: ReadonlySet<number>;
}

/**
 * The reader of an object whose list is its first member `name`, ASCII and written without escapes, that is one. A list
 * that stands deeper is named by its path, the names of the objects around it before its own, and for a `name` of null
 * the text is the list itself.
 *
 * `parse` reads the text of a list of its elements, for a server whose numbers have to be rewritten before a parser
 * reads them. It keeps every list a list, with each of its items in its place: where the elements that ended in one part
 * take 1 MiB or more together, it finds an empty string in the place of a long one, and of a list or object that stays
 * text, which is set there once it answered.
 */
export function jsonListReader(
  name: string | readonly string[] | null,
  parse: (text: string) => unknown = JSON.parse,
): JsonListReader {
  const path = name === null ? [] : typeof name === "string" ? [name] : name;
  /** How deep the list's elements stand: in the list, and in the objects around it. */
  const elementDepth = path.length + 1;
  /** The object without its elements, and how many of these pieces came before its list. */
  const rest: Buffer[] = [];
  let restBytes = 0;
  let headPieces = 0;
  /**
   * The element that has not ended: the pieces it came in, or once it is a large one its text in memory of its own, so
   * that the parts it came in can go, after the bracket of a list of its own.
   */
  let pieces: Buffer[] = [];
  let memory: Buffer | undefined;
  let unfinished = 0;
  const textPlaces = new Set<number>();

  let place: "before" | "inside" | "after" = "before";
  let state: "unread" | "open" | "ended" | "other" = "unread";
  let depth = 0;
  let inString = false;
  let escaped = false;
  /** How deep the members stand among which the next name of the path is looked for, and that name. */
  let memberDepth = 1;
  let wanted = path[0] ?? "";
  /** How much of that name the last string among these members was, or -1 where it was another. */
  let matched = -1;
  /** Whether the value that comes is that of the name. */
  let named = false;
  /** Whether anything but space came since the list opened or its last comma, and whether it had a comma. */
  let begun = false;
  let separated = false;

  const keepRest = (piece: Buffer): void => {
    if (piece.length > 0) rest.push(piece);
    restBytes += piece.length;
  };
  const keepElement = (piece: Buffer): void => {
    const length = unfinished + piece.length;
    if (memory === undefined && length < BATCH_MAX_BYTES) {
      if (piece.length > 0) pieces.push(piece);
    } else {
      // Beside its bytes there is room for the two brackets.
      if (memory === undefined || memory.length < length + 2) {
        const larger = Buffer.allocUnsafeSlow(2 * length + 2);
        larger[0] = LIST_OPENS;
        let filled = 1;
        for (const held of memory === undefined ? pieces : [memory.subarray(1, 1 + unfinished)]) {
          filled += held.copy(larger, filled);
        }
        if (memory !== undefined) giveBack(memory);
        pieces = [];
        memory = larger;
      }
      piece.copy(memory, 1 + unfinished);
    }
    unfinished = length;
  };
  /** Puts away what came up to the list's opening bracket at `at`, and answers where its first element begins. */
  const listBegins = (part: Buffer, from: number, at: number): number => {
    keepRest(part.subarray(from, at + 1));
    headPieces = rest.length;
    place = "inside";
    begun = false;
    return at + 1;
  };
  /** The elements in the text of the unfinished one and `piece`, which ends it, and nothing of it held any more. */
  const ended = (piece: Buffer): unknown[] => {
    keepElement(piece);
    const [small, large, length] = [pieces, memory, unfinished];
    pieces = [];
    memory = undefined;
    unfinished = 0;
    if (large === undefined) {
      const text = small.length === 1 ? small[0]! : Buffer.concat(small);
      return parse(`[${text.toString("utf8")}]`) as unknown[];
    }
    large[1 + length] = LIST_CLOSES;
    return readList(large.subarray(0, length + 2), LONG_STRING_BYTES, parse, textPlaces);
  };

  return {
    take(part) {
      let elements: unknown[] = [];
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
          if (depth === memberDepth && matched !== -1) {
            const read = part.toString("latin1", start, Math.min(at, start + wanted.length + 1));
            matched = wanted.startsWith(read, matched) ? matched + read.length : -1;
          }
          if (at === part.length) break;
          if (part[at] === BACKSLASH) {
            escaped = true;
            matched = -1;
          } else inString = false;
          at += 1;
          continue;
        }
        const byte = part[at]!;
        if (depth === 0) {
          if (state === "unread" && byte === (path.length === 0 ? LIST_OPENS : OBJECT_OPENS)) {
            state = "open";
            depth = 1;
            if (path.length === 0) from = listBegins(part, from, at);
          } else if (!isSpace(byte)) {
            state = "other";
            break;
          }
          at += 1;
          continue;
        }
        switch (byte) {
          case QUOTE:
            inString = true;
            matched = 0;
            begun = true;
            break;
          case LIST_OPENS:
          case OBJECT_OPENS:
            begun = true;
            if (depth === memberDepth && named && place === "before") {
              if (memberDepth === path.length) {
                if (byte === LIST_OPENS) from = listBegins(part, from, at);
              } else if (byte === OBJECT_OPENS) {
                wanted = path[memberDepth]!;
                memberDepth += 1;
              }
            }
            depth += 1;
            break;
          case LIST_CLOSES:
          case OBJECT_CLOSES:
            depth -= 1;
            if (depth < elementDepth && place === "inside") {
              // Where nothing came of an element the list is empty, or it ends after a comma: the parser refuses another.
              const isCutShort = !begun && comma === -1 && separated;
              elements = ended(isCutShort ? Buffer.from(",") : part.subarray(from, at));
              from = at;
              place = "after";
            }
            if (depth === 0) state = "ended";
            else if (depth < memberDepth) {
              memberDepth = depth;
              wanted = path[depth - 1]!;
            }
            break;
          case COMMA:
            if (depth === elementDepth && place === "inside") {
              // A comma after nothing is no end of an element: it stays in the text of the next one.
              if (begun) {
                comma = at;
                separated = true;
              }
              begun = !begun;
            }
            break;
          case COLON:
            begun = true;
            if (depth === memberDepth) named = matched === wanted.length;
            break;
          default:
            if (!begun) begun = !isSpace(byte);
        }
        at += 1;
      }
      if (place !== "inside") {
        keepRest(part.subarray(from));
        return elements;
      }
      if (comma !== -1) {
        elements = ended(part.subarray(from, comma));
        from = comma + 1;
      }
      keepElement(part.subarray(from));
      return elements;
    },
    head: () =>
      headPieces === 0
        ? null
        : `${Buffer.concat(rest.slice(0, headPieces)).toString("utf8")}]${"}".repeat(path.length)}`,
    end: () => (state === "ended" ? Buffer.concat(rest).toString("utf8") : null),
    get unfinished() {
      return unfinished;
    },
    get rest() {
      return restBytes;
    },
    textPlaces,
  };
}
