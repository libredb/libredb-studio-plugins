/**
 * A reader of SQL that takes a backslash in quotes for an escape, as Hive's lexer does (HiveLexer.g of 3.1.3), written
 * as one expression and sharing nothing with the package's own reading, which it is held against.
 */
const PIECE =
  /('(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*"|`(?:``|[^`])*`)|(--[^\n\r]*|\/\*[^]*?\*\/|\s+)|([\w\u0080-\uffff]+)|([^])/y;

export interface OtherReading {
  /** Its words outside quotes and comments, in upper case. */
  readonly words: readonly string[];
  /** Where each `;` of its code stands. */
  readonly ends: readonly number[];
  /** Whether code or a quote stands behind the first `;`. */
  readonly goesOn: boolean;
  /** Whether it ends inside a quote. */
  readonly open: boolean;
}

export function otherReading(text: string): OtherReading {
  const words: string[] = [];
  const ends: number[] = [];
  let [goesOn, open] = [false, false];
  for (PIECE.lastIndex = 0; PIECE.lastIndex < text.length;) {
    const at = PIECE.lastIndex;
    const [, quoted, room, word, sign] = PIECE.exec(text) as RegExpExecArray;
    if (room !== undefined) continue;
    if (ends.length > 0) goesOn = true;
    if (word !== undefined) words.push(word.toUpperCase());
    if (sign === ";") ends.push(at);
    if (quoted === undefined && ["'", '"', "`"].includes(sign as string)) return { words, ends, goesOn, open: true };
  }
  return { words, ends, goesOn, open };
}

/** Texts of quotes, backslashes, `;` and words behind each of `starts`, the same for the same seed. */
export function* randomTexts(starts: readonly string[], count: number, seed: number): Generator<string> {
  const pieces = [
    "DROP",
    "INSERT",
    "t",
    "1",
    "'",
    "'",
    '"',
    "\\",
    "\\",
    "\\'",
    "\\\n",
    "'\\'",
    "''",
    ";",
    ";",
    "--",
    "/*",
    "*/",
    "\n",
    ",",
  ];
  let state = seed;
  const next = (below: number): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  for (let nth = 0; nth < count; nth += 1) {
    const body = Array.from({ length: 2 + next(12) }, () => pieces[next(pieces.length)]);
    yield `${starts[next(starts.length)]} ${body.join(next(2) === 0 ? " " : "")}`;
  }
}
