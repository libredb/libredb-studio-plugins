/**
 * The reader of an answer. It is not `JSON.parse`, because the server writes a float that is no number bare, whole
 * numbers past 2^53, one key twice where a column is named twice, and leaves a cell without a value out.
 *
 * Behind a LEFT JOIN without a match the server leaves the cells of the joined table out and writes the ones behind them
 * under the names of the columns before, so a cell belongs to a column by its place in a full row alone. How many cells a
 * row leaves out is told, and whose they are is for the reader of the statement to say (execute.ts).
 *
 * It walks the text once and builds the cells as it goes, within bounds it counts itself. What it cannot read as an
 * answer of Manticore is a failure and never a part of a result.
 */
import { ManticoreError, notManticore } from "./errors";
import { LAST_ROW } from "./limit";
import { type AnswerColumn, cellOf } from "./values";

export interface ResultSet {
  /** Undefined for what a write answers, which has no rows. */
  readonly columns: readonly AnswerColumn[] | undefined;
  readonly rows: readonly (readonly unknown[])[];
  /** The most cells a row leaves out, each of them null at its end. */
  readonly leftOut: number;
  /** The rows of a result, or the rows a write changed. */
  readonly total: number;
  readonly warning: string;
}

/** The sentence of an answer that is an error, or the sets of one that is none. */
export type ReadAnswer = { readonly error: string } | { readonly sets: readonly ResultSet[] };

const MAX_CELLS = 5_000_000;
/**
 * The most rows a search is asked for, and room for those of its facets and of `SHOW META` behind them. A row takes
 * several times what its one cell does: 3,400,000 of them, all that 32 MiB hold, took 240 MiB of heap.
 */
const MAX_ROWS = LAST_ROW + 100_000;
const MAX_COLUMNS = 10_000;
const MAX_SETS = 100;
const MAX_DEPTH = 16;
/** The longest bare word that is looked at; the longest number is a double written without an exponent. */
const MAX_WORD = 400;

/** An answer that is there and cannot be read says nothing about what a write did, so both failures leave it open. */
const tooMany = (what: string): ManticoreError =>
  new ManticoreError("byte-budget-refusal", `This answer has more than ${what}, the most this package reads.`, {
    unsettled: true,
  });
const TOO_MANY_CELLS = `${MAX_CELLS.toLocaleString("en-US")} cells`;
const TOO_MANY_ROWS = `${MAX_ROWS.toLocaleString("en-US")} rows`;
const TOO_MANY_COLUMNS = `${MAX_COLUMNS.toLocaleString("en-US")} columns`;

const SPACE = /[ \t\r\n]*/y;
const BARE = /[^\s,\]}"[{:]+/y;

class Reader {
  private at = 0;
  private cells = 0;
  private rowsRead = 0;

  constructor(private readonly text: string) {}

  read(): ReadAnswer {
    const error = this.peek() === "{" ? this.errorObject() : undefined;
    const sets: ResultSet[] = [];
    if (error === undefined) {
      this.list(() => {
        if (sets.length === MAX_SETS) throw tooMany(`${MAX_SETS} results`);
        const set = this.set();
        if ("error" in set) return set;
        sets.push(set);
        return undefined;
      });
    }
    const failed = error ?? this.failed;
    if (failed !== undefined) return { error: failed };
    this.space();
    if (this.at !== this.text.length || sets.length === 0) throw notManticore();
    return { sets };
  }

  /** The first error a set of a list held, which stands for the whole answer. */
  private failed: string | undefined;

  private space(): void {
    SPACE.lastIndex = this.at;
    SPACE.test(this.text);
    this.at = SPACE.lastIndex;
  }

  private peek(): string | undefined {
    this.space();
    return this.text[this.at];
  }

  private take(sign: string): void {
    if (this.peek() !== sign) throw notManticore();
    this.at += 1;
  }

  /** The members between two brackets, each read by `member`. */
  private members(open: string, close: string, member: () => void): void {
    this.take(open);
    if (this.peek() === close) {
      this.at += 1;
      return;
    }
    for (;;) {
      member();
      if (this.peek() !== ",") break;
      this.at += 1;
    }
    this.take(close);
  }

  private object(member: (key: string) => void): void {
    this.members("{", "}", () => {
      const key = this.string();
      this.take(":");
      member(key);
    });
  }

  private list(item: () => { readonly error: string } | undefined): void {
    this.members("[", "]", () => {
      const found = item();
      this.failed ??= found?.error;
    });
  }

  private string(): string {
    if (this.peek() !== '"') throw notManticore();
    const start = this.at;
    let end = start;
    let escaped = false;
    for (;;) {
      end = this.text.indexOf('"', end + 1);
      if (end === -1) throw notManticore();
      let back = end;
      while (this.text[back - 1] === "\\") back -= 1;
      if (back < end) escaped = true;
      if ((end - back) % 2 === 0) break;
    }
    this.at = end + 1;
    const body = this.text.slice(start + 1, end);
    if (!escaped && !body.includes("\\")) return body;
    try {
      return JSON.parse(this.text.slice(start, end + 1)) as string;
    } catch {
      throw notManticore();
    }
  }

  private word(): string {
    this.space();
    BARE.lastIndex = this.at;
    const word = BARE.exec(this.text)?.[0];
    if (word === undefined || word.length > MAX_WORD) throw notManticore();
    this.at = BARE.lastIndex;
    return word;
  }

  private number(): number {
    const value = cellOf(this.word(), "long long");
    if (typeof value !== "number") throw notManticore();
    return value;
  }

  /** Passes over a value of a member this package does not use. */
  private skip(depth = 0): void {
    if (depth > MAX_DEPTH) throw notManticore();
    const sign = this.peek();
    if (sign === '"') this.string();
    else if (sign === "{") this.object(() => this.skip(depth + 1));
    else if (sign === "[") this.members("[", "]", () => this.skip(depth + 1));
    else this.word();
  }

  /** The sentence of an object that stands for a whole answer. */
  private errorObject(): string {
    let error: string | undefined;
    this.object((key) => {
      if (key === "error" && this.peek() === '"') error = this.string();
      else this.skip();
    });
    this.space();
    if (error === undefined || error === "" || this.at !== this.text.length) throw notManticore();
    return error;
  }

  private set(): ResultSet | { readonly error: string } {
    let [error, warning]: [string | undefined, string] = [undefined, ""];
    let total: number | undefined;
    let columns: readonly AnswerColumn[] | undefined;
    let found: Pick<ResultSet, "rows" | "leftOut"> | undefined;
    this.object((key) => {
      switch (key) {
        case "error":
          error = this.string();
          return;
        case "warning":
          warning = this.string();
          return;
        case "total":
          total = this.number();
          return;
        case "columns":
          columns = this.columns();
          return;
        case "data":
          // The columns stand in front of the rows in every answer that was seen, and a row is read against them.
          if (columns === undefined || found !== undefined) throw notManticore();
          found = this.rows(columns);
          return;
        default:
          this.skip();
      }
    });
    if (error !== undefined && error !== "") return { error };
    // Buddy leaves the member out of the answer to a search, and of no write.
    if (total === undefined || total < 0 || (columns === undefined && error === undefined)) throw notManticore();
    return { columns, rows: found?.rows ?? [], leftOut: found?.leftOut ?? 0, total, warning };
  }

  private columns(): readonly AnswerColumn[] {
    const list: AnswerColumn[] = [];
    this.members("[", "]", () => {
      if (list.length === MAX_COLUMNS) throw tooMany(TOO_MANY_COLUMNS);
      let column: AnswerColumn | undefined;
      this.object((name) => {
        if (column !== undefined) throw notManticore();
        let type = "";
        this.object((key) => {
          if (key === "type") type = this.string();
          else this.skip();
        });
        column = { name, type };
      });
      if (column === undefined) throw notManticore();
      list.push(column);
    });
    return list;
  }

  private rows(columns: readonly AnswerColumn[]): Pick<ResultSet, "rows" | "leftOut"> {
    const rows: (readonly unknown[])[] = [];
    const width = columns.length;
    let leftOut = 0;
    this.members("[", "]", () => {
      // Counted before the row is made: one that leaves its cells out is as wide as the others.
      this.cells += Math.max(1, width);
      if (this.cells > MAX_CELLS) throw tooMany(TOO_MANY_CELLS);
      this.rowsRead += 1;
      if (this.rowsRead > MAX_ROWS) throw tooMany(TOO_MANY_ROWS);
      const row: unknown[] = Array.from({ length: width }, () => null);
      let at = 0;
      const cell = (key: string): void => {
        const column = columns[at];
        // Buddy names the one cell of some answers otherwise than their column.
        if (column === undefined || (key !== column.name && width > 1)) throw notManticore();
        row[at] = this.cell(column);
        at += 1;
      };
      // Buddy writes a row without a cell as an empty list.
      if (this.peek() === "[") this.members("[", "]", () => cell(""));
      else this.object(cell);
      leftOut = Math.max(leftOut, width - at);
      rows.push(row);
    });
    return { rows, leftOut };
  }

  private cell({ name, type }: AnswerColumn): unknown {
    if (this.peek() === '"') return this.string();
    BARE.lastIndex = this.at;
    const word = BARE.exec(this.text)?.[0] ?? "";
    const value = word.length > MAX_WORD ? undefined : cellOf(word, type);
    if (value === undefined) {
      throw new ManticoreError(
        "query",
        `The server wrote something that is no number in the column ${name.slice(0, 100)}, so this answer cannot be read.`,
        { unsettled: true },
      );
    }
    this.at += word.length;
    return value;
  }
}

export function readAnswer(text: string): ReadAnswer {
  return new Reader(text).read();
}
