/**
 * What stands around the rows of an answer, read from its bytes without a value made of them: for the answer of a
 * statement that may write, which has to be read to its end also where nobody wants its rows or one of them is too large
 * (`http-transport.ts`).
 */
const QUOTE = 0x22;
const COMMA = 0x2c;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

const isSpace = (byte: number): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

export interface AnswerFrame {
  /** Takes the bytes that follow the ones before, and keeps only what stands outside the list of rows. */
  take(part: Buffer): void;
  /** The object with an empty list of rows: a JSON text once it ended, null before that. */
  end(): string | null;
  /** How many rows ended so far. */
  readonly rows: number;
  /** The bytes it keeps. The caller bounds them. */
  readonly rest: number;
}

/** What stands before the list of rows, white space aside, is its name and a colon. */
const ROWS_NAME = /"results"\s*:\s*$/;
/** As many of the bytes before a list as are looked at for its name. */
const NAME_BYTES = 64;

/** The frame of an answer with its rows in its member `results`. */
export function createAnswerFrame(): AnswerFrame {
  const kept: Buffer[] = [];
  let rest = 0;
  let rows = 0;
  let place: "before" | "inside" | "after" = "before";
  let depth = 0;
  let inString = false;
  let escaped = false;
  let ended = false;
  /** Whether anything of a row came since the list opened or its last comma. */
  let begun = false;

  const namesRows = (piece: Buffer): boolean =>
    ROWS_NAME.test(
      Buffer.concat([...kept, piece])
        .subarray(-NAME_BYTES)
        .toString("latin1"),
    );

  const keep = (piece: Buffer): void => {
    // A copy, so that the part it came in, mostly rows, can go.
    if (piece.length > 0) kept.push(Buffer.from(piece));
    rest += piece.length;
  };

  return {
    take(part) {
      let from = 0;
      for (let at = 0; at < part.length; at += 1) {
        const byte = part[at]!;
        if (inString) {
          if (escaped) escaped = false;
          else if (byte === BACKSLASH) escaped = true;
          else if (byte === QUOTE) inString = false;
          continue;
        }
        const isAmongRows = place === "inside" && depth === 2;
        if (byte === LIST_OPENS || byte === OBJECT_OPENS) {
          depth += 1;
          if (isAmongRows) begun = true;
          if (place === "before" && depth === 2 && byte === LIST_OPENS && namesRows(part.subarray(from, at))) {
            place = "inside";
            keep(part.subarray(from, at + 1));
          }
        } else if (byte === LIST_CLOSES || byte === OBJECT_CLOSES) {
          depth -= 1;
          if (isAmongRows) {
            if (begun) rows += 1;
            place = "after";
            from = at;
          }
          ended = depth === 0;
        } else if (byte === COMMA) {
          if (isAmongRows) {
            rows += 1;
            begun = false;
          }
        } else {
          if (byte === QUOTE) inString = true;
          if (isAmongRows && !isSpace(byte)) begun = true;
        }
      }
      if (place !== "inside") keep(part.subarray(from));
    },
    end: () => (ended ? Buffer.concat(kept).toString("utf8") : null),
    get rows() {
      return rows;
    },
    get rest() {
      return rest;
    },
  };
}

/** Where the first element of the JSON list `text` ends: its comma or the bracket that closes the list. */
export function firstElementEnd(text: string): number {
  let depth = 0;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === QUOTE) {
      for (at += 1; at < text.length && text.charCodeAt(at) !== QUOTE; at += 1) {
        if (text.charCodeAt(at) === BACKSLASH) at += 1;
      }
    } else if (code === LIST_OPENS || code === OBJECT_OPENS) depth += 1;
    else if (code === LIST_CLOSES || code === OBJECT_CLOSES) {
      depth -= 1;
      if (depth === 0) return at;
    } else if (code === COMMA && depth === 1) return at;
  }
  return text.length;
}
