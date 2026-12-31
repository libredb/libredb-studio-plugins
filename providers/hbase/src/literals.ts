/**
 * The small part of Ruby a line of the hbase shell is written in: a command's name and, behind it, texts, whole numbers,
 * lists of texts and options. It goes over the text once and looks nowhere back.
 *
 * A text stands for bytes. In single quotes a backslash escapes a quote and itself and is kept before everything else,
 * as in Ruby. In double quotes the escapes are those the shell itself writes; another one is refused, since it would
 * name other bytes than the reader of the line expects.
 */

/** Bytes between quotes. */
export interface Text {
  readonly kind: "text";
  readonly bytes: Buffer;
}
/** A whole number by its digits. */
export interface Digits {
  readonly kind: "digits";
  readonly digits: string;
}
export interface List {
  readonly kind: "list";
  readonly items: readonly (Text | Digits)[];
}
export type Value = Text | Digits | List;
export type Options = ReadonlyMap<string, Value>;

export interface Line {
  readonly name: string;
  readonly values: readonly Value[];
  /** What stands in braces, or as `NAME => value` behind the last comma. */
  readonly options: Options | undefined;
}

/** A refusal on its way out of the reader. Its sentence repeats no word of the text. */
export class Refused extends Error {}

export function refuse(sentence: string): never {
  throw new Refused(sentence);
}

const MAX_DIGITS = 19;
/** The most words and marks of a line: a hundred columns and every option take about 250. */
const MAX_TOKENS = 1_000;

const UNENDED = "A quote opens and does not close.";
const ESCAPES =
  'Between double quotes a backslash stands before ", \\, #, n, t, r or xHH alone. Use single quotes for a text with other backslashes.';
const INTERPOLATION = "Studio puts nothing in the place of #{, #$ and #@. Write \\# for the character.";
const UNQUOTED = "A table, a row, a column and a value stand between quotes.";
const FORM = "Write one command as in the hbase shell, for example scan 'shop:orders', {LIMIT => 10}.";
const ONE_COMMAND = "Studio runs one command at a time.";
const NUMBER = `A number is whole and has at most ${MAX_DIGITS} digits, without a zero before them.`;

type Mark = "=>" | "," | "{" | "}" | "[" | "]" | ";";
type Token =
  Text | Digits | { readonly kind: "name"; readonly name: string } | { readonly kind: "mark"; readonly mark: Mark };

const NAMED_ESCAPES: Readonly<Record<string, number>> = Object.freeze({
  '"': 0x22,
  "\\": 0x5c,
  "#": 0x23,
  n: 0x0a,
  t: 0x09,
  r: 0x0d,
});

/** Where the quote that opens at `start` closes. */
function endOfText(text: string, start: number): number {
  const quote = text[start];
  for (let at = start + 1; at < text.length; at += 1) {
    if (text[at] === "\\") at += 1;
    else if (text[at] === quote) return at;
  }
  return refuse(UNENDED);
}

/** The bytes of what stands between two double quotes. */
function doubleQuoted(source: string): Buffer {
  const bytes = Buffer.alloc(Buffer.byteLength(source, "utf8"));
  const marked = /\\(?:x([0-9A-Fa-f]{1,2})|([\s\S]))|#[{$@]/g;
  let length = 0;
  let from = 0;
  for (const match of source.matchAll(marked)) {
    length += bytes.write(source.slice(from, match.index), length, "utf8");
    from = match.index + match[0].length;
    if (match[0].startsWith("#")) refuse(INTERPOLATION);
    const [, hex, letter = ""] = match;
    const byte = hex === undefined ? NAMED_ESCAPES[letter] : Number.parseInt(hex, 16);
    bytes[length] = byte ?? refuse(ESCAPES);
    length += 1;
  }
  length += bytes.write(source.slice(from), length, "utf8");
  return bytes.subarray(0, length);
}

const singleQuoted = (source: string): Buffer => Buffer.from(source.replaceAll(/\\(['\\])/g, "$1"), "utf8");

const BLANK = /\s+/y;
const COMMENT = /#[^\n]*/y;
const WORD = /[A-Za-z_][A-Za-z0-9_?!]*/y;
const NUMERAL = /[0-9][A-Za-z0-9_.]*/y;
const MARK = /=>|[,{}[\];]/y;

function* tokensOf(text: string): Generator<Token> {
  let at = 0;
  const taken = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0];
    at += found?.length ?? 0;
    return found;
  };
  for (let count = 0; ; count += 1) {
    while (taken(BLANK) !== undefined || taken(COMMENT) !== undefined);
    if (at >= text.length) return;
    if (count === MAX_TOKENS) refuse(`A command has at most ${MAX_TOKENS.toLocaleString("en-US")} words and marks.`);
    const first = text[at] as string;
    if (first === "'" || first === '"') {
      const end = endOfText(text, at);
      const source = text.slice(at + 1, end);
      at = end + 1;
      yield { kind: "text", bytes: first === "'" ? singleQuoted(source) : doubleQuoted(source) };
      continue;
    }
    const numeral = taken(NUMERAL);
    if (numeral !== undefined) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(numeral) || numeral.length > MAX_DIGITS) refuse(NUMBER);
      yield { kind: "digits", digits: numeral };
      continue;
    }
    const name = taken(WORD);
    if (name !== undefined) {
      yield { kind: "name", name };
      continue;
    }
    yield { kind: "mark", mark: (taken(MARK) ?? refuse(FORM)) as Mark };
  }
}

/** Reads the tokens one after another, with a look at the next. */
class Reader {
  private next: Token | undefined;

  constructor(private readonly tokens: Generator<Token>) {
    this.advance();
  }

  private advance(): void {
    const { value, done } = this.tokens.next();
    this.next = done === true ? undefined : value;
  }

  get token(): Token | undefined {
    return this.next;
  }

  take(): Token | undefined {
    const taken = this.next;
    this.advance();
    return taken;
  }

  /** Takes `mark` where it is next. */
  takes(mark: Mark): boolean {
    const is = this.next?.kind === "mark" && this.next.mark === mark;
    if (is) this.advance();
    return is;
  }
}

/** A text or a number. */
function plainValue(reader: Reader): Text | Digits {
  const token = reader.take();
  if (token?.kind === "text" || token?.kind === "digits") return token;
  return refuse(token?.kind === "name" ? UNQUOTED : FORM);
}

function value(reader: Reader): Value {
  if (!reader.takes("[")) return plainValue(reader);
  const items: (Text | Digits)[] = [];
  if (reader.takes("]")) return { kind: "list", items };
  do items.push(plainValue(reader));
  while (reader.takes(","));
  return reader.takes("]") ? { kind: "list", items } : refuse(FORM);
}

/** Adds the options that follow, up to `}` or to the end of the command. */
function options(reader: Reader, inBraces: boolean): Options {
  const read = new Map<string, Value>();
  if (inBraces && reader.takes("}")) return read;
  do {
    const token = reader.take();
    if (token?.kind !== "name") return refuse("An option is written NAME => value, its name without quotes.");
    if (!reader.takes("=>")) return refuse(UNQUOTED);
    if (read.has(token.name)) return refuse("An option stands there twice.");
    read.set(token.name, value(reader));
  } while (reader.takes(","));
  if (inBraces && !reader.takes("}")) return refuse(FORM);
  return read;
}

/** The one command `text` holds. Throws `Refused` for another text. */
export function readLine(text: string): Line {
  if (!text.isWellFormed()) refuse("The text holds half of a character, which has no bytes.");
  const reader = new Reader(tokensOf(text));
  const first = reader.take();
  if (first === undefined) return refuse("Write one command.");
  if (first.kind !== "name") return refuse(FORM);
  const values: Value[] = [];
  let named: Options | undefined;
  const ends = (): boolean => reader.token === undefined || (reader.token.kind === "mark" && reader.token.mark === ";");
  if (!ends()) {
    do {
      if (named !== undefined) return refuse("Options stand at the end of a command, once.");
      if (reader.takes("{")) named = options(reader, true);
      else if (reader.token?.kind === "name") named = options(reader, false);
      else values.push(value(reader));
    } while (reader.takes(","));
  }
  reader.takes(";");
  if (reader.token !== undefined) return refuse(`${ONE_COMMAND} A comma stands between its words.`);
  return { name: first.name, values, options: named };
}
