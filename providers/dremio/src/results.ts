/**
 * The rows of a job that is over. They are handed out in parts of at most 500, each by its offset, and a part is asked
 * for only when the reader needs it. A row waits as the text the server sent; its values are made as it is answered.
 *
 * Where the rows end is proved and not assumed. A query counts them, so one that hands out fewer fails. The count of
 * any other statement is not one of its rows (it is 0 for SHOW, whose rows come all the same), so that one ends with
 * the part that has none.
 */
import {
  type Column,
  type PageBound,
  readerSource,
  type ResultSource,
  type Warning,
} from "@libredb/provider-sdk/calls";
import { isObject, itemsOf, MAX_COLUMNS, membersOf, NotJson, type Span, valueOf } from "./answer";
import type { Answer, Send } from "./client";
import { DremioError } from "./errors";
import { cellOf, typeName, typeText } from "./values";

/** The most rows of a part. */
const MAX_PART = 500;
const MAX_ROWS = 1_000_000;
const MAX_CELLS = 5_000_000;
const MAX_TOTAL_MIB = 256;
/** How much text of rows is made into values at once, but for a row that is larger by itself. */
const BATCH_LENGTH = 1_048_576;

const many = (count: number): string => count.toLocaleString("en-US");
const NO_RESULT = "The answer does not have the shape of a result.";
const FEWER = "Fewer rows arrived than Dremio counted. The result is not whole.";
const TOO_MANY_COLUMNS = `The result has more than ${many(MAX_COLUMNS)} columns, the most this package reads. Select fewer columns.`;
const TOO_MANY_CELLS = `The result has more than ${many(MAX_CELLS)} values or ${many(MAX_ROWS)} rows, the most this package reads at once. Select fewer rows or columns.`;
const TOO_LARGE = `The result is larger than ${MAX_TOTAL_MIB} MiB, the most this package reads at once. Select fewer rows or columns.`;
const ROW_TOO_LARGE = "One row is larger than 32 MiB, the most this package reads. Select fewer columns.";
const NOT_DONE = "Dremio answered that this was not done.";

/** The columns a write answers its count of rows in. */
const COUNTS: ReadonlySet<string> = new Set(["Rows Inserted", "Rows Updated", "Rows Deleted", "Rows Merged"]);

interface ResultInput {
  readonly send: Send;
  /** The id of the job. */
  readonly id: string;
  readonly page: PageBound;
  /** Whether the statement is a query, whose count is one of its rows. */
  readonly isQuery: boolean;
  /** Called once, when the result is closed. */
  readonly closed: () => void;
}

export interface ReadResult {
  readonly source: ResultSource;
  readonly warnings: readonly Warning[];
}

/** One part: its text and where each row stands in it. */
interface Part {
  readonly text: string;
  readonly rows: readonly Span[];
  readonly rowCount: number;
  readonly schema: string;
}

interface Head {
  readonly columns: readonly Column[];
  readonly types: readonly string[];
  /** The place of each column by its name. */
  readonly places: ReadonlyMap<string, number>;
}

function noResult(): DremioError {
  return new DremioError("connection", NO_RESULT);
}

/** `read`, with a text that is not the JSON it should be as the failure of an answer. */
function reading<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw error instanceof NotJson ? noResult() : error;
  }
}

/** The part `text` holds, which may have at most `asked` rows. */
function partOf(text: string, asked: number): Part {
  const members = new Map(membersOf(text, valueOf(text)));
  const [counted, schema, rows] = ["rowCount", "schema", "rows"].map((name) => members.get(name));
  if (counted === undefined || schema === undefined || rows === undefined) throw noResult();
  const written = text.slice(counted.start, counted.end);
  const rowCount = /^\d{1,15}$/.test(written) ? Number(written) : Number.NaN;
  const spans: Span[] = [];
  for (const row of itemsOf(text, rows)) {
    if (spans.length === asked) throw noResult();
    spans.push(row);
  }
  if (Number.isNaN(rowCount)) throw noResult();
  return { text, rows: spans, rowCount, schema: text.slice(schema.start, schema.end) };
}

function headOf(schema: string): Head {
  let described: unknown;
  try {
    described = JSON.parse(schema);
  } catch {
    throw noResult();
  }
  if (!Array.isArray(described)) throw noResult();
  if (described.length > MAX_COLUMNS) throw new DremioError("byte-budget-refusal", TOO_MANY_COLUMNS);
  const places = new Map<string, number>();
  const types: string[] = [];
  const columns = (described as readonly unknown[]).map((column, at): Column => {
    const { name, type } = isObject(column) ? column : ({} as Record<string, unknown>);
    // Of two columns of one name the server renames the second, so two of one name are none of its answers.
    if (typeof name !== "string" || name === "" || places.has(name)) throw noResult();
    places.set(name, at);
    types.push(typeName(type));
    const shown = typeText(type);
    return shown === "" ? { name } : { name, type: shown };
  });
  return { columns, types, places };
}

/** The cells of the row at `span`: every column has one, since the server writes a null as such. */
function cellsOf(text: string, span: Span, { columns, types, places }: Head): readonly unknown[] {
  const cells: unknown[] = Array.from({ length: columns.length });
  let filled = 0;
  for (const [name, { start, end }] of membersOf(text, span)) {
    const at = places.get(name);
    if (at === undefined || cells[at] !== undefined) throw noResult();
    cells[at] = cellOf(text.slice(start, end), types[at] as string);
    filled += 1;
  }
  if (filled !== columns.length) throw noResult();
  return cells;
}

/** The parts of a job's rows, each asked for when it is wanted. */
class Parts {
  /** The rows still wanted, and the ones read. */
  private left: number;
  private read = 0;
  private bytes = 0;
  /** The most rows the next part is asked for; it falls where a part is too large. */
  private most = MAX_PART;
  private schema: string | undefined;
  private isOver = false;

  constructor(private readonly input: Omit<ResultInput, "closed">) {
    this.left = "unlimited" in input.page ? Number.POSITIVE_INFINITY : input.page.limit;
  }

  get done(): boolean {
    return this.isOver;
  }

  async next(): Promise<Part> {
    const [answer, asked] = await this.ask();
    this.bytes += answer.bytes;
    if (this.bytes > MAX_TOTAL_MIB * 1_048_576) throw new DremioError("byte-budget-refusal", TOO_LARGE);
    const part = reading(() => partOf(answer.text, asked));
    this.schema ??= part.schema;
    if (part.schema !== this.schema) throw noResult();
    const { length } = part.rows;
    this.read += length;
    this.left -= length;
    if (this.read > MAX_ROWS) throw new DremioError("byte-budget-refusal", TOO_MANY_CELLS);
    if (this.input.isQuery) {
      if (this.read > part.rowCount) throw noResult();
      if (length === 0 && asked > 0 && this.read < part.rowCount) throw new DremioError("connection", FEWER);
      this.isOver = this.read === part.rowCount || this.left <= 0;
    } else this.isOver = length === 0 || this.left <= 0;
    return part;
  }

  /** The next part's text, asked for again with fewer rows where it is too large. */
  private async ask(): Promise<readonly [Answer, number]> {
    for (;;) {
      const asked = Math.min(this.most, Math.max(this.left, 1));
      try {
        const query = { offset: String(this.read), limit: String(asked) };
        // oxlint-disable-next-line no-await-in-loop -- one part after the other.
        return [await this.input.send({ operation: "results", parts: [this.input.id], query }), asked];
      } catch (error) {
        if (!(error instanceof DremioError) || error.kind !== "byte-budget-refusal") throw error;
        if (asked === 1) throw new DremioError("byte-budget-refusal", ROW_TOO_LARGE);
        this.most = Math.max(1, Math.floor(asked / 5));
      }
    }
  }
}

/** What the rows of a statement that is no query say of it. */
interface Told {
  /** The rows it changed: the one value of its count, or the records of each file a new table was made of. */
  readonly changed: number | undefined;
  /** Whether Dremio says that it did nothing. */
  readonly isUndone: boolean;
}

/** What `part`, the whole of an answer, says of its statement. */
function toldBy(part: Part, head: Head): Told {
  const { columns, places } = head;
  const isCount = columns.length === 1 && part.rows.length === 1 && COUNTS.has(columns[0]?.name ?? "");
  const at = isCount ? 0 : columns[0]?.name === "Fragment" ? places.get("Records") : undefined;
  const ok = columns.length === 2 && places.has("summary") ? places.get("ok") : undefined;
  let sum = 0;
  let isUndone = false;
  if (at === undefined && ok === undefined) return { changed: undefined, isUndone };
  for (const row of part.rows) {
    const cells = cellsOf(part.text, row, head);
    const count = at === undefined ? undefined : cells[at];
    sum += typeof count === "number" && count >= 0 ? count : Number.NaN;
    isUndone ||= ok !== undefined && cells[ok] === false;
  }
  return { changed: part.rows.length > 0 && Number.isSafeInteger(sum) ? sum : undefined, isUndone };
}

/** The result of the job `id`, whose first rows are read before this answers. */
export async function readResult({ closed, ...input }: ResultInput): Promise<ReadResult> {
  const { isQuery } = input;
  const parts = new Parts(input);
  const first = await parts.next();
  const held: Part[] = [first];
  // Only the part behind the first one says whether a statement that is no query has more rows.
  if (!isQuery && !parts.done) held.push(await parts.next());
  const head = headOf(first.schema);

  let cells = 0;
  /** The next row of the first part held. */
  let at = 0;
  const rowsOf = (part: Part): readonly (readonly unknown[])[] => {
    const rows: (readonly unknown[])[] = [];
    let length = 0;
    for (; at < part.rows.length && length < BATCH_LENGTH; at += 1) {
      const span = part.rows[at] as Span;
      length += span.end - span.start;
      rows.push(reading(() => cellsOf(part.text, span, head)));
    }
    return rows;
  };
  const counted = (part: Part): void => {
    cells += part.rows.length * head.columns.length;
    if (cells > MAX_CELLS) throw new DremioError("byte-budget-refusal", TOO_MANY_CELLS);
  };
  for (const part of held) counted(part);

  const told = isQuery || !parts.done ? undefined : reading(() => toldBy(first, head));
  const rowCount = isQuery ? first.rowCount : told?.changed;
  const warnings: readonly Warning[] = told?.isUndone === true ? [{ message: NOT_DONE, severity: "warning" }] : [];
  const source = readerSource(
    head.columns,
    {
      async read() {
        for (;;) {
          let part = held[0];
          if (part === undefined) {
            // oxlint-disable-next-line no-await-in-loop -- one part after the other.
            part = await parts.next();
            counted(part);
            held.push(part);
          }
          const rows = rowsOf(part);
          if (at === part.rows.length) {
            held.shift();
            at = 0;
          }
          const done = parts.done && held.every(({ rows: more }) => more.length === 0);
          if (rows.length > 0 || done) return { rows, done };
        }
      },
      async close() {
        // The job is over, so nothing is told the server: the next part is simply not asked for.
        held.length = 0;
        closed();
      },
    },
    rowCount === undefined ? {} : { rowCount },
  );
  return { source, warnings };
}
