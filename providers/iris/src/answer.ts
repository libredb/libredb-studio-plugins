/**
 * The answer to a statement, read from its JSON text. The numerals of the rows are kept as they were written, since
 * `JSON.parse` would round what a double cannot hold, and a cell that came as an object or a list is kept as the text
 * it was written in. The values are counted while they are read, before most of them exist.
 */
import { IrisError, notIris } from "./errors";

/** A number of a cell, as the server wrote it. */
export class Numeral {
  constructor(readonly text: string) {}
}

/** A cell that came as an object or a list, because its text reads as one. */
export class Nested {
  constructor(readonly text: string) {}
}

export type Cell = string | boolean | null | Numeral | Nested;

export interface HeadColumn {
  readonly name: string;
  readonly type: string;
}

export interface ResultSet {
  readonly columns: readonly HeadColumn[];
  readonly rows: readonly (readonly Cell[])[];
}

/** An error as the API states it: its words, and its own number. */
export interface ServerError {
  readonly words: string;
  readonly number: number | undefined;
}

export type StatementAnswer = { readonly errors: readonly ServerError[] } | { readonly sets: readonly ResultSet[] };

const MAX_VALUES = 2_000_000;
/** Rows of all sets together: a row takes more memory than a value does, and a page has no more than 100,000. */
const MAX_ROWS = 500_000;
const MAX_COLUMNS = 10_000;
const MAX_SETS = 100;
/** How deep a part may be that is read as `JSON.parse` does: the status, and a result that holds an error. */
const MAX_DEPTH = 100;
const TOO_MANY_VALUES =
  "The answer holds more than 2,000,000 values, the most this package reads at once. Choose fewer columns or rows.";
const TOO_MANY_ROWS =
  "The answer holds more than 500,000 rows, the most this package reads at once. Run what makes each result by itself.";
const TOO_WIDE = "The answer has more than 10,000 columns, the most this package reads.";
const TOO_MANY_SETS = "The statement answered more than 100 result sets, the most this package reads.";

const tooLarge = (sentence: string): IrisError => new IrisError("byte-budget-refusal", sentence, { unsettled: true });

export function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON of `text`, or undefined for a text that is none. */
export function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const NUMERAL = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WORDS: readonly (readonly [string, boolean | null])[] = [
  ["true", true],
  ["false", false],
  ["null", null],
];

/** The errors a result states itself, in a status of its own. */
const errorsWithin = (result: unknown): readonly ServerError[] =>
  (isObject(result) ? errorsOf(result.status) : undefined) ?? [];

/** Reads one JSON text from front to back. Every member goes on from `at` and leaves it behind what it read. */
class Reader {
  private at = 0;
  private values = 0;
  private rows = 0;
  /** Whether the text may end here, in front of the brace that closes it. */
  private mayEnd = false;

  constructor(private readonly text: string) {}

  /** The next character that is no space, without taking it. */
  private peek(): string {
    let character = this.text.charAt(this.at);
    while (character === " " || character === "\n" || character === "\r" || character === "\t") {
      character = this.text.charAt(++this.at);
    }
    return character;
  }

  private take(character: string): void {
    if (this.peek() !== character) throw notIris();
    this.at++;
  }

  /** Takes a comma, or the character that closes; answers whether the list goes on. */
  private goesOn(close: string): boolean {
    const next = this.peek();
    if (next === "" && this.mayEnd) return false;
    if (next !== "," && next !== close) throw notIris();
    this.at++;
    return next === ",";
  }

  /** The end of the string that begins at `from`, behind its quote. */
  private stringEnd(from: number): number {
    for (let quote = this.text.indexOf('"', from + 1); quote !== -1; quote = this.text.indexOf('"', quote + 1)) {
      let slashes = 0;
      while (this.text.charAt(quote - 1 - slashes) === "\\") slashes++;
      if (slashes % 2 === 0) return quote + 1;
    }
    throw notIris();
  }

  private string(): string {
    if (this.peek() !== '"') throw notIris();
    const from = this.at;
    this.at = this.stringEnd(from);
    const inner = this.text.slice(from + 1, this.at - 1);
    if (!inner.includes("\\")) return inner;
    const read = jsonOf(this.text.slice(from, this.at));
    if (typeof read !== "string") throw notIris();
    return read;
  }

  /** The text of the next value, which is an object or a list, `most` of them within each other. */
  private nested(most = Number.POSITIVE_INFINITY): string {
    const from = this.at;
    const open: string[] = [];
    do {
      const character = this.text.charAt(this.at);
      if (character === "") throw notIris();
      if (character === '"') {
        this.at = this.stringEnd(this.at);
        continue;
      }
      if (character === "{") open.push("}");
      else if (character === "[") open.push("]");
      else if ((character === "}" || character === "]") && open.pop() !== character) throw notIris();
      if (open.length > most) throw notIris();
      this.at++;
    } while (open.length > 0);
    return this.text.slice(from, this.at);
  }

  private numeral(): string {
    NUMERAL.lastIndex = this.at;
    const [text] = NUMERAL.exec(this.text) ?? [];
    if (text === undefined) throw notIris();
    this.at += text.length;
    return text;
  }

  private cell(): Cell {
    if (++this.values > MAX_VALUES) throw tooLarge(TOO_MANY_VALUES);
    const next = this.peek();
    if (next === '"') return this.string();
    if (next === "{" || next === "[") return new Nested(this.nested());
    const word = WORDS.find(([each]) => this.text.startsWith(each, this.at));
    if (word === undefined) return new Numeral(this.numeral());
    this.at += word[0].length;
    return word[1];
  }

  /** The next value as `JSON.parse` reads it. */
  plain(): unknown {
    const next = this.peek();
    if (next === '"') return this.string();
    if (next !== "{" && next !== "[") {
      const cell = this.cell();
      return cell instanceof Numeral ? Number(cell.text) : cell;
    }
    const read = jsonOf(this.nested(MAX_DEPTH));
    if (read === undefined) throw notIris();
    return read;
  }

  private passOver(): void {
    const next = this.peek();
    if (next === "{" || next === "[") this.nested();
    else this.plain();
  }

  private list<Item>(item: () => Item): readonly Item[] {
    this.take("[");
    const items: Item[] = [];
    if (this.peek() === "]") {
      this.at++;
      return items;
    }
    do items.push(item());
    while (this.goesOn("]"));
    return items;
  }

  /** Reads an object: each member `reads` names by what it has for it, once. Any other is passed over. */
  private members(reads: Readonly<Record<string, () => unknown>>): Readonly<Record<string, unknown>> {
    this.take("{");
    const members: Record<string, unknown> = {};
    if (this.peek() === "}") {
      this.at++;
      return members;
    }
    do {
      const name = this.string();
      this.take(":");
      if (Object.hasOwn(members, name)) throw notIris();
      if (Object.hasOwn(reads, name)) members[name] = reads[name]?.();
      else this.passOver();
    } while (this.goesOn("}"));
    return members;
  }

  private row(): readonly Cell[] {
    if (++this.rows > MAX_ROWS) throw tooLarge(TOO_MANY_ROWS);
    return this.list(() => this.cell());
  }

  private set(): ResultSet {
    const plain = (): unknown => this.plain();
    const { columns, content } = this.members({
      columns: () =>
        this.list(() => {
          const { name, type } = this.members({ name: plain, type: plain });
          if (typeof name !== "string" || typeof type !== "string") throw notIris();
          return { name, type };
        }),
      content: () => this.list(() => this.row()),
    }) as { columns?: ResultSet["columns"]; content?: ResultSet["rows"] };
    if (columns === undefined || content === undefined) throw notIris();
    if (columns.length > MAX_COLUMNS) throw tooLarge(TOO_WIDE);
    if (content.some((row) => row.length !== columns.length)) throw notIris();
    return { columns, rows: content };
  }

  /**
   * The whole text: the status, and the result as a list of sets or as an object. A result that is an object may hold a
   * whole answer of its own with an error in it, and only then may the text end without its last brace.
   */
  answer(): { readonly status: unknown; readonly result: unknown } {
    let sets = 0;
    const { status, result } = this.members({
      status: () => this.plain(),
      result: () => {
        if (this.peek() !== "[") {
          const within = this.plain();
          this.mayEnd = errorsWithin(within).length > 0;
          return within;
        }
        return this.list(() => {
          if (++sets > MAX_SETS) throw tooLarge(TOO_MANY_SETS);
          return this.set();
        });
      },
    });
    if (this.peek() !== "") throw notIris();
    return { status, result };
  }
}

/** The errors of a `status`, or undefined for something that is none. */
export function errorsOf(status: unknown): readonly ServerError[] | undefined {
  if (!isObject(status) || !Array.isArray(status.errors)) return undefined;
  return status.errors.map((each: unknown) => {
    const { error, code } = isObject(each) ? each : {};
    return {
      words: typeof error === "string" ? error : "",
      number: typeof code === "number" ? code : undefined,
    };
  });
}

/**
 * Reads the answer to a statement. An error stands in the status, or in a status of its own within the result when the
 * API failed while it wrote the rows; there are never rows beside one.
 */
export function readAnswer(text: string): StatementAnswer {
  const { status, result } = new Reader(text).answer();
  const errors = errorsOf(status);
  if (errors === undefined) throw notIris();
  if (errors.length > 0) return { errors };
  if (Array.isArray(result)) return { sets: result as readonly ResultSet[] };
  const within = errorsWithin(result);
  if (within.length === 0) throw notIris();
  return { errors: within };
}

/** A cell of a catalog query as a text, where null and an empty text are the same. */
export function asText(cell: Cell | undefined): string {
  if (cell === undefined || cell === null || cell === "\0") return "";
  return cell instanceof Numeral || cell instanceof Nested ? cell.text : String(cell);
}

/** A cell of a catalog query as a whole number, or undefined for one that is none. */
export function asCount(cell: Cell | undefined): number | undefined {
  const text = asText(cell);
  const number = /^\d{1,16}$/.test(text) ? Number(text) : undefined;
  return Number.isSafeInteger(number) ? number : undefined;
}
