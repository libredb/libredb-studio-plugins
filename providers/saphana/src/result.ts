/**
 * The rows of a result, read from the server's cursor as they are asked for, about a megabyte at a time.
 *
 * The server answers at most 32 rows with the statement and then as many as a fetch asks for, whatever their size, so
 * each fetch asks for what the rows before it make room for. A large object comes with its first 1,024 characters; the
 * rest is read while the cursor is open, one row after another, once Studio was told the size of a large one. A value
 * is shown whole or refused, because a document that was cut looks whole.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type RowBatch } from "@libredb/provider-sdk/calls";
import { fromCesu } from "./cesu";
import { type Answer, type AnswerPart, ByteReader, HOLD_CURSORS, MESSAGE, neededPart, PART, ROWS } from "./codec";
import { HanaError, MalformedError } from "./errors";
import { type Session, statementRequest } from "./session";
import { binaryText, cellReader, type ColumnFacts, LongValue, longTypeOf, type Read } from "./values";

/** The most columns of one result. */
export const MAX_COLUMNS = 4_096;
/** The most columns of every result of one answer together. */
export const MAX_ANSWER_COLUMNS = 16_384;
/** The most rows the server answers a statement with, and a fetch. */
const FIRST_ROWS = 32;
export const MAX_FETCH_ROWS = 32_767;
/** The size a fetch aims at. */
const FETCH_BYTES = 1024 * 1024;
const FETCH_GROWTH = 10;
/** The most one large object may be. */
export const LOB_MAX_BYTES = 16 * 1024 * 1024;
/** The most of a large object one request asks for, in what its type counts. */
const LOB_PIECE = 1024 * 1024;

const COLUMN_BYTES = 24;

/** The columns of a result, from the part that describes them. */
export function readColumns({ count, body }: AnswerPart): readonly ColumnFacts[] {
  if (count < 1 || count > MAX_COLUMNS) throw new MalformedError();
  const facts = new ByteReader(body);
  const names = body.subarray(count * COLUMN_BYTES);
  const columns: ColumnFacts[] = [];
  for (let index = 0; index < count; index++) {
    facts.skip(1);
    const code = facts.u8();
    const [scale, length] = [facts.i16(), facts.i16()];
    facts.skip(2 + 3 * 4);
    columns.push({ code, scale, length, name: nameAt(names, facts.i32()) });
  }
  return columns;
}

function nameAt(names: Buffer, offset: number): string {
  if (offset < 0) return "";
  const reader = new ByteReader(names);
  reader.skip(offset);
  const name = reader.take(reader.u8());
  return fromCesu(name);
}

/** How many rows the next fetch asks for, after one that asked for `last` and answered `rows` rows in `bytes`. */
function nextFetchRows(last: number, rows: number, bytes: number): number {
  const fitting = Math.floor(FETCH_BYTES / (Math.max(bytes, 1) / rows));
  return Math.max(1, Math.min(fitting, last * FETCH_GROWTH, MAX_FETCH_ROWS));
}

/** The UTF-16 units of the text `bytes` hold: each is one run of bytes, which only its first starts. */
function unitsOf(bytes: Buffer): number {
  let units = 0;
  for (const byte of bytes) if ((byte & 0xc0) !== 0x80) units += 1;
  return units;
}

function megabytes(bytes: number): string {
  return `${Math.ceil((bytes / (1024 * 1024)) * 10) / 10} MiB`;
}

/** One result set of an answer. */
export interface ResultSet {
  readonly columns: readonly ColumnFacts[];
  readonly cursor: Buffer;
  readonly rows: AnswerPart;
}

/** Stands for the first rows of a result that came without them, as every one but a procedure's first does. */
const NO_ROWS_YET: AnswerPart = Object.freeze({ kind: PART.rows, attributes: 0, count: 0, body: Buffer.alloc(0) });

/**
 * The result sets of `answer`: each a description, a cursor and its first rows. A prepared query is described when it is
 * prepared, and its answer may then hold no description: `prepared` stands in for the first set's.
 */
export function resultSets(answer: Answer, prepared?: AnswerPart): readonly ResultSet[] {
  const sets: ResultSet[] = [];
  let columns = prepared === undefined ? undefined : readColumns(prepared);
  let total = 0;
  for (const part of answer.parts) {
    if (part.kind === PART.columns) {
      total += part.count;
      // Names may share their bytes, so the size of the answer does not bound what its columns become.
      if (total > MAX_ANSWER_COLUMNS) {
        throw new HanaError(
          "query",
          `The results of this statement have more than ${MAX_ANSWER_COLUMNS} columns together, which is more than Studio reads.`,
        );
      }
      columns = readColumns(part);
    } else if (part.kind === PART.cursor) {
      if (columns === undefined) throw new MalformedError();
      sets.push({ columns, cursor: Buffer.from(part.body), rows: NO_ROWS_YET });
      columns = undefined;
    } else if (part.kind === PART.rows) {
      const set = sets.pop();
      if (set?.rows !== NO_ROWS_YET) throw new MalformedError();
      sets.push({ ...set, rows: part });
    }
  }
  return sets;
}

export type Row = readonly unknown[];

/** How a result set is read. */
export interface Reading {
  /** Whether the server commits by itself after each request. */
  readonly commits: boolean;
  readonly mostRows: number;
  /** How many characters of a large object are wanted, where not the whole of it. */
  readonly mostCharacters?: number;
}

/** Reads a result set from its first rows to its last. */
export class CursorReader {
  private readers: readonly Read[] = [];
  private readonly hasLongValues: boolean;
  private rows: readonly Row[] = [];
  /** The next of `rows` to be answered. */
  private at = 0;
  /** Whether `rows` are the last the cursor has. */
  private last: boolean;
  /** Whether the cursor needs no word to be closed. */
  private closed: boolean;
  /** Whether Studio was told the size of the next row. */
  private told = false;
  private asked = FIRST_ROWS;
  private bytes: number;
  private left: number;
  private came: number;

  private readonly commits: boolean;
  private readonly mostCharacters: number;

  constructor(
    private readonly session: Session,
    private readonly set: ResultSet,
    { commits, mostRows, mostCharacters = Number.POSITIVE_INFINITY }: Reading,
    private readonly signal: AbortSignal,
  ) {
    const { columns, rows } = set;
    this.commits = commits;
    this.mostCharacters = mostCharacters;
    this.hasLongValues = columns.some(({ code }) => longTypeOf(code) !== undefined);
    this.left = mostRows;
    this.bytes = rows.body.length;
    this.came = this.bytes;
    ({ last: this.last, closed: this.closed } = this.stateOf(rows));
  }

  /** Reads the rows that came with the statement. It is apart from the constructor, so one that fails can be closed. */
  start(): void {
    const { columns, rows } = this.set;
    this.readers = columns.map((column) => cellReader(column, (name) => this.session.shown(name)));
    this.rows = this.decoded(rows, FIRST_ROWS);
    ({ last: this.last } = this.stateOf(rows));
  }

  /** The next rows, at least one unless there are none, or the size of the next. */
  async read(): Promise<RowBatch> {
    if (this.at === this.rows.length && !this.last) await this.next();
    if (this.hasLongValues) return this.readWithLongValues();
    const rows = this.rows.slice(this.at);
    this.at = this.rows.length;
    return { rows, done: this.last };
  }

  /** How many bytes of answers came since this was last asked. */
  taken(): number {
    const { came } = this;
    this.came = 0;
    return came;
  }

  /** Closes the cursor on the server, which otherwise keeps it for as long as the connection. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const parts = [{ kind: PART.cursor, count: 1, body: this.set.cursor }];
    await this.session.tidy({ type: MESSAGE.closeCursor, parts }, this.commits);
  }

  private async next(): Promise<void> {
    const before = this.rows.length;
    this.asked = before === 0 ? FIRST_ROWS : nextFetchRows(this.asked, before, this.bytes);
    const asked = Math.min(this.asked, this.left);
    const size = Buffer.alloc(4);
    size.writeInt32LE(asked);
    const parts = [
      { kind: PART.cursor, count: 1, body: this.set.cursor },
      { kind: PART.fetchSize, count: 1, body: size },
    ];
    const { answer } = await this.session.ask({ type: MESSAGE.fetch, parts }, this.signal, { commits: this.commits });
    const part = neededPart(answer, PART.rows);
    this.rows = this.decoded(part, asked);
    this.at = 0;
    this.bytes = part.body.length;
    this.came += this.bytes;
    ({ last: this.last, closed: this.closed } = this.stateOf(part));
    // An answer without a row that is not the last would be asked for again and again.
    if (this.rows.length === 0 && !this.last) throw new MalformedError();
  }

  private stateOf({ attributes }: AnswerPart): { readonly last: boolean; readonly closed: boolean } {
    const closed = (attributes & ROWS.closed) !== 0;
    return { last: closed || (attributes & ROWS.last) !== 0 || this.left === 0, closed };
  }

  private decoded({ count, body }: AnswerPart, most: number): readonly Row[] {
    if (count > most) throw new MalformedError();
    const reader = new ByteReader(body);
    const rows: Row[] = [];
    for (let index = 0; index < count; index++) rows.push(this.readers.map((read) => read(reader)));
    const kept = rows.slice(0, this.left);
    this.left -= kept.length;
    return kept;
  }

  /** The next rows with their large objects, until they come to about a batch, or the size of a row that is one. */
  private async readWithLongValues(): Promise<RowBatch> {
    const rows: Row[] = [];
    let bytes = 0;
    for (; this.at < this.rows.length; this.at++) {
      const row = this.rows[this.at] as Row;
      const size = this.sizeOf(row);
      if (size >= BATCH_MAX_BYTES && !this.told) {
        this.told = true;
        return { rows, done: false, nextRowBytes: size };
      }
      if (rows.length > 0 && bytes + size > BATCH_MAX_BYTES) break;
      // oxlint-disable-next-line no-await-in-loop -- one value is read after another on the one connection.
      rows.push(await this.whole(row));
      this.told = false;
      bytes += size;
    }
    return { rows, done: this.last && this.at === this.rows.length };
  }

  /** What the large objects of `row` come to as they are shown. @throws {HanaError} Where that is more than is read. */
  private sizeOf(row: Row): number {
    let total = 0;
    if (this.mostCharacters !== Number.POSITIVE_INFINITY) return total;
    for (const [index, value] of row.entries()) {
      if (!(value instanceof LongValue)) continue;
      const { name, code } = this.set.columns[index] as ColumnFacts;
      const shown = longTypeOf(code)?.holds === "binary" ? value.bytes * 2 : value.bytes;
      total += shown;
      if (value.bytes > LOB_MAX_BYTES || shown > PAGE_MAX_BYTES - BATCH_MAX_BYTES) {
        throw new HanaError(
          "query",
          `Column ${this.session.shown(name)} holds a value of ${megabytes(value.bytes)}, more than Studio reads. Select a part of it with SUBSTRING.`,
        );
      }
      if (total > PAGE_MAX_BYTES - BATCH_MAX_BYTES) {
        throw new HanaError(
          "query",
          `The large values of one row, up to column ${this.session.shown(name)}, come to more than Studio reads. Select fewer of them.`,
        );
      }
    }
    return total;
  }

  private async whole(row: Row): Promise<Row> {
    const cells: unknown[] = [];
    for (const [index, value] of row.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one value is read after another on the one connection.
      cells.push(value instanceof LongValue ? await this.longValue(value, index) : value);
    }
    return cells;
  }

  private async longValue(value: LongValue, index: number): Promise<string> {
    const { counts, holds } = longTypeOf((this.set.columns[index] as ColumnFacts).code) ?? {};
    const units = counts === "characters" ? unitsOf : (bytes: Buffer): number => bytes.length;
    const wanted = Math.min(counts === "characters" ? value.characters : value.bytes, this.mostCharacters);
    const pieces = [value.first];
    let have = units(value.first);
    let bytes = value.first.length;
    while (have < wanted) {
      // oxlint-disable-next-line no-await-in-loop -- each piece starts where the one before it ended.
      const piece = await this.piece(value.locator, have + 1, Math.min(LOB_PIECE, wanted - have));
      if (piece.length === 0) throw new MalformedError();
      have += units(piece);
      bytes += piece.length;
      if (bytes > value.bytes) throw new MalformedError();
      pieces.push(piece);
    }
    const whole = Buffer.concat(pieces);
    return holds === "binary" ? binaryText(whole) : fromCesu(whole);
  }

  private async piece(locator: Buffer, offset: number, length: number): Promise<Buffer> {
    const body = Buffer.alloc(24);
    locator.copy(body, 0);
    body.writeBigInt64LE(BigInt(offset), 8);
    body.writeInt32LE(length, 16);
    const parts = [{ kind: PART.lobRequest, count: 1, body }];
    const { answer } = await this.session.ask({ type: MESSAGE.readLob, parts }, this.signal, { commits: this.commits });
    const reader = new ByteReader(neededPart(answer, PART.lobData).body);
    // The locator, the options, the length of the data and 3 bytes of nothing.
    reader.skip(8 + 1);
    const size = reader.i32();
    reader.skip(3);
    this.came += size;
    return reader.take(size);
  }
}

/** The most the answers of one read of the catalog are together. */
export const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
/** The most values they hold together, each row counted as one more: a value of one byte takes many times that here. */
export const MAX_CATALOG_VALUES = 3_000_000;

const tooMuch = (what: string): HanaError =>
  new HanaError("query", `The server's answers to this read ${what}, which is more than Studio reads.`);

/** What one read of the catalog may still take, over every query it sends. */
export class ReadBudget {
  private bytes = MAX_CATALOG_BYTES;
  private values = MAX_CATALOG_VALUES;

  /** Takes `bytes` of answers with `rows` in them. */
  take(bytes: number, rows: readonly Row[]): void {
    this.bytes -= bytes;
    this.values -= rows.length * ((rows[0]?.length ?? 0) + 1);
    if (this.bytes < 0) throw tooMuch("are larger than 64 MiB together");
    if (this.values < 0) throw tooMuch(`hold more than ${MAX_CATALOG_VALUES} values together`);
  }
}

/** What a query of the package's own runs with. */
export interface Asking {
  readonly session: Session;
  readonly signal: AbortSignal;
  readonly budget: ReadBudget;
}

/** Every row of a query of the package's own, whose text bounds how many it answers. */
export async function queryRows(
  { session, signal, budget }: Asking,
  statement: string,
  { commits = true, mostCharacters }: { readonly commits?: boolean; readonly mostCharacters?: number } = {},
): Promise<readonly Row[]> {
  const { answer } = await session.ask(statementRequest(statement), signal, { commits, options: HOLD_CURSORS });
  try {
    return await readAll({ session, signal, budget }, answer, commits, mostCharacters);
  } catch (error) {
    // Its cursor may be open, and nothing on this connection is worth keeping it for.
    session.close();
    throw error;
  }
}

async function readAll(
  { session, signal, budget }: Asking,
  answer: Answer,
  commits: boolean,
  mostCharacters: number | undefined,
): Promise<readonly Row[]> {
  const [set] = resultSets(answer);
  if (set === undefined) throw new MalformedError();
  const reading = {
    commits,
    mostRows: Number.POSITIVE_INFINITY,
    ...(mostCharacters === undefined ? {} : { mostCharacters }),
  };
  const reader = new CursorReader(session, set, reading, signal);
  reader.start();
  const rows: Row[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one read follows another.
    const batch = await reader.read();
    budget.take(reader.taken(), batch.rows);
    for (const row of batch.rows) rows.push(row);
    if (batch.done) break;
  }
  await reader.close();
  return rows;
}
