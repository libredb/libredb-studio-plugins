/**
 * What an answer of BigQuery says beside its rows, found in its bytes as they come and before a row is made of any.
 *
 * Whether the job is complete and what it billed stand behind the rows, so the text of the rest is needed at once, and
 * the rows wait as the bytes they are.
 */
const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

/** The member that holds the rows, as its name stands in the text. */
export const ROWS = "rows";

export interface Envelope {
  /** Takes the bytes that follow the ones before. */
  take(part: Buffer): void;
  /** The object up to its rows, with an empty list there: a JSON text once that list began, null before. */
  head(): string | null;
  /** The object with an empty list in the place of its rows: null until it ended, and of a text that is another. */
  whole(): string | null;
  /** The bytes it holds. */
  readonly bytes: number;
  /** The bytes that came after the last comma between two rows, or of all of them before there was one. */
  readonly tail: number;
}

/** The envelope of an answer, whose rows are its first member `rows` that is a list, as `jsonListReader` finds them. */
export function createEnvelope(): Envelope {
  const pieces: Buffer[] = [];
  let bytes = 0;
  let tail = 0;
  /** How many pieces came before the rows, or -1 before their list began. */
  let headPieces = -1;
  let inRows = false;
  let begun = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  /** How much of the name the last string was, or -1 where it was another. */
  let matched = -1;
  /** Whether the value that comes is that of the name. */
  let named = false;

  const keep = (piece: Buffer): void => {
    if (piece.length > 0) pieces.push(piece);
    bytes += piece.length;
  };
  const text = (of: readonly Buffer[]): string => Buffer.concat(of).toString("utf8");

  return {
    take(part) {
      let from = 0;
      let at = 0;
      tail += part.length;
      while (at < part.length) {
        if (inString) {
          if (escaped) {
            escaped = false;
            at += 1;
            continue;
          }
          const start = at;
          while (at < part.length && part[at] !== QUOTE && part[at] !== BACKSLASH) at += 1;
          if (depth === 1 && matched !== -1) {
            const read = part.toString("latin1", start, Math.min(at, start + ROWS.length + 1));
            matched = ROWS.startsWith(read, matched) ? matched + read.length : -1;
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
        switch (byte) {
          case QUOTE:
            inString = true;
            matched = 0;
            break;
          case COLON:
            named = matched === ROWS.length;
            break;
          case COMMA:
            if (inRows && depth === 2) tail = part.length - at - 1;
            break;
          case LIST_OPENS:
          case OBJECT_OPENS:
            begun = true;
            depth += 1;
            if (byte === LIST_OPENS && depth === 2 && named && headPieces === -1) {
              keep(part.subarray(from, at + 1));
              headPieces = pieces.length;
              inRows = true;
            }
            break;
          case LIST_CLOSES:
          case OBJECT_CLOSES:
            depth -= 1;
            if (inRows && depth === 1) {
              inRows = false;
              from = at;
            }
            break;
          default:
        }
        at += 1;
      }
      if (!inRows) keep(part.subarray(from));
    },
    head: () => (headPieces === -1 ? null : `${text(pieces.slice(0, headPieces))}]}`),
    whole: () => (begun && depth === 0 ? text(pieces) : null),
    get bytes() {
      return bytes;
    },
    get tail() {
      return tail;
    },
  };
}
