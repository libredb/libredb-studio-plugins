/**
 * One reply as the console's grid shows it, made as the reply comes: the decoding of an integer reply past 2^53, the
 * commands whose list is really pairs, stream entries, cursor pages and INFO's sections. Ported from Studio's legacy
 * provider (src/lib/db/providers/keyvalue/redis.ts at ee6a8a52f, `formatResult` and the readers beside it) with its
 * shapes and sentences.
 *
 * `ReplyRows` is told a reply by its parts (`ReplySink` in resp.ts) and hands on each row as soon as its last part
 * came, so a reply of any size needs the room of one row here. RESP2 says a list's count before its first element, so
 * the columns and the row count are known before the first row, but for a stream's fields, which each entry may add
 * to.
 *
 * Pure: nothing here reads a connection. A reply this reader cannot describe raises a plain `Error` with the shape it
 * found, which the console words as the editor's "Redis error: ..." (`redisError` in client.ts).
 */
import { BATCH_MAX_BYTES, encodedRowBytes } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { ReplyBuilder, type ReplySink, type ReplyValue, VALUE_BYTES } from "./resp";

/** INFO's answer: its rows keyed by `fields`, and the count the grid shows. */
export interface RedisCommandResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly fields: readonly string[];
  readonly rowCount: number;
}

/** Where the rows of a reply go. */
export interface RowTaker {
  /** Takes the next row, whose cells take `bytes` bytes or more. */
  row(cells: readonly unknown[], bytes: number): void;
  /**
   * The row that comes next takes `bytes` bytes or more by itself, `BATCH_MAX_BYTES` at the least: whether to read on
   * in it. Asked before the part that makes it so large is read, and again as it grows.
   */
  large(bytes: number): boolean;
}

/** What a cell takes in its row whatever it holds: an empty text and a number are not free. */
const CELL_BYTES = 8;

/** The text of a value, whose bytes give their memory back now, unless they share it, as Node has its small buffers do. */
function textOf(bytes: Buffer): string {
  const text = bytes.toString();
  if (bytes.length === bytes.buffer.byteLength) (bytes.buffer as ArrayBuffer).transfer(0);
  return text;
}

/**
 * A bulk or status string is decoded from its UTF-8 bytes, which is what `call` does. An integer
 * reply, which `stringNumbers` hands over as its digits, becomes a number when it is exact as one
 * and a bigint when it is not, so `INCR` on a 64-bit counter shows the server's own digits.
 * Reading the reply in bytes rather than through `call` is what keeps the two kinds apart: under
 * `stringNumbers`, `call` decodes both to the same text, and `(integer)` is the distinction
 * redis-cli draws between them.
 */
function decodeReply(reply: unknown): unknown {
  if (Buffer.isBuffer(reply)) return textOf(reply);
  if (typeof reply === "string") {
    const value = Number(reply);
    return Number.isSafeInteger(value) ? value : BigInt(reply);
  }
  if (Array.isArray(reply)) return reply.map(decodeReply);
  return reply;
}

/** `JSON.stringify` for a nested reply: a bigint is written as its digits, which it cannot do itself. */
function stringifyReply(reply: unknown): string {
  return JSON.stringify(reply, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
}

/** How much of a value is shown in the message of a reply that is not as it should be. */
const SHOWN_LENGTH = 80;

/** What stands where something else should, for a message: a list by its length, since it can be large. */
function described(reply: unknown): string {
  if (Array.isArray(reply)) return `a list of ${reply.length}`;
  return stringifyReply(typeof reply === "string" ? reply.slice(0, SHOWN_LENGTH) : reply);
}

/** What the shortest element of a list takes in JSON: one character, and what divides it from the next. */
const JSON_ELEMENT_BYTES = 2;

/** How many pieces of a JSON text are kept one by one before they are joined: each takes more room than what it says. */
const JSON_PIECES_MAX = 1024;

/** The JSON of an element that is a list, written as its parts come, so it needs the room of its text and no more. */
class NestedJson {
  private written = "";
  private pieces: string[] = [];
  /** For each list that has not ended, whether an element of it was written. */
  private readonly open: boolean[] = [];

  /** Whether every list that began has ended. */
  get whole(): boolean {
    return this.open.length === 0;
  }

  list(): void {
    this.element("[");
    this.open.push(false);
  }

  listEnd(): void {
    this.open.pop();
    this.piece("]");
  }

  /** Writes the JSON of an element, or its start where it is a list. */
  element(json: string): void {
    if (this.open.at(-1) === true) this.piece(",");
    else if (!this.whole) this.open[this.open.length - 1] = true;
    this.piece(json);
  }

  text(): string {
    this.written += this.pieces.join("");
    this.pieces = [];
    return this.written;
  }

  private piece(text: string): void {
    this.pieces.push(text);
    if (this.pieces.length === JSON_PIECES_MAX) this.text();
  }
}

/** The sorted-set range commands whose reply gains a score per member under `WITHSCORES`. */
const ZSET_RANGE_COMMANDS: ReadonlySet<string> = new Set(["ZRANGE", "ZREVRANGE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE"]);

/**
 * True when the caller passed `option`, read case-insensitively from the command's
 * own arguments. `WITHSCORES`, `NOVALUES` and `NOSCORES` all change the shape of a
 * reply, so each one is read from the args rather than inferred from the command
 * name, which cannot tell `ZSCAN board 0` from `ZSCAN board 0 NOSCORES`.
 */
function hasReplyOption(args: readonly string[], option: string): boolean {
  return args.some((arg) => arg.toUpperCase() === option);
}

/**
 * The two column names a flat `[name, value, ...]` reply is read into, or `null`
 * when the command's list is not a list of pairs (#1454).
 *
 * `HGETALL` has always been read this way and keeps its columns. `CONFIG GET`
 * answers `[parameter, value, ...]`. A sorted-set range answers `[member, score,
 * ...]` only when the caller asked for `WITHSCORES`: without it the reply is a
 * plain member list, which belongs on the generic `index`/`value` shape, so the
 * option is checked rather than the command alone.
 */
function flatPairColumns(command: string, args: readonly string[]): readonly [string, string] | null {
  if (command === "HGETALL") return ["field", "value"];
  if (command === "CONFIG") return args[0]?.toUpperCase() === "GET" ? ["parameter", "value"] : null;
  if (ZSET_RANGE_COMMANDS.has(command)) {
    return hasReplyOption(args, "WITHSCORES") ? ["member", "score"] : null;
  }
  return null;
}

/** The entry-id column of a stream reply, and the header a stream field of that name gets instead. */
const STREAM_ID_COLUMN = "id";
const STREAM_ID_FIELD_COLUMN = `${STREAM_ID_COLUMN} (field)`;

/**
 * The columns of a cursor reply, or `null` when the command's reply is not a
 * cursor page. `SCAN` and `SSCAN` list one element per row; `HSCAN` and `ZSCAN`
 * list pairs, unless the caller asked for `NOVALUES` or `NOSCORES`, which drop
 * the second half and leave one element per row (#1454).
 */
function scanReplyColumns(command: string, args: readonly string[]): readonly string[] | null {
  switch (command) {
    case "SCAN":
      return ["cursor", "key"];
    case "SSCAN":
      return ["cursor", "member"];
    case "HSCAN":
      return hasReplyOption(args, "NOVALUES") ? ["cursor", "field"] : ["cursor", "field", "value"];
    case "ZSCAN":
      return hasReplyOption(args, "NOSCORES") ? ["cursor", "member"] : ["cursor", "member", "score"];
    default:
      return null;
  }
}

/** How the elements of one reply's list become rows. */
interface ListShape {
  /** The result's columns so far; only a stream's grow. */
  readonly fields: readonly string[];
  /** The grid's count of the result's rows, from the list's header. */
  readonly rowCount: number;
  /** Whether a later element may add columns. */
  readonly widens?: true;
  /** Whether an element that is a list is handed over as its JSON, and not as its elements. */
  readonly json?: true;
  /** Takes the next element, and answers the row it completes. */
  element(value: unknown): readonly unknown[] | undefined;
  /** Whether the next element, a list of `count`, is one whose elements are taken one by one. */
  opens?(count: number): boolean;
  /** The reply ended: a row that says so where it had none. */
  last?(): readonly unknown[] | undefined;
}

/** A plain list: one row per element, under its place. An element that is a list itself is written as JSON. */
function plainList(count: number): ListShape {
  let index = 0;
  return {
    fields: ["index", "value"],
    rowCount: count,
    json: true,
    element: (item) => [(index += 1), typeof item === "object" ? stringifyReply(item) : String(item)],
  };
}

/** One row per pair of a flat `[name, value, ...]` reply. */
function pairList(count: number, columns: readonly [string, string]): ListShape {
  let name: string | undefined;
  return {
    fields: columns,
    rowCount: count / 2,
    element(item) {
      if (name === undefined) {
        name = String(item);
        return undefined;
      }
      const row = [name, String(item)];
      name = undefined;
      return row;
    },
  };
}

/**
 * `XRANGE`/`XREVRANGE`: one `[id, [field, value, ...]]` entry per row, and the header is `id` plus every field name the
 * entries used, in first-seen order.
 *
 * Redis does not require the entries of a stream to share fields, so the header is the union of the fields of the
 * entries read so far, and an entry missing one gets an empty cell rather than the column being dropped for the entries
 * that do have it. A row has a cell for each field seen by then, its own included, so a later entry's row may be wider.
 * The entry id has its own column, so a stream field also called `id` is shown beside it under `id (field)` rather than
 * overwriting the value that addresses the row.
 *
 * The header is `id`, then each distinct field name in first-seen order, a field named `id` written `id (field)`, and
 * that list made unique by `uniqueFieldNames`: Redis accepts an empty field name (measured on 8.10.2, `XADD s * "" v`),
 * which is shown under `(No column name)`, and a field literally named like a header made here is numbered rather than
 * sharing a column. A header once read stays the field's: those of later fields are made unique beside it.
 *
 * A malformed entry raises. Redis always answers `[id, [field, value, ...]]` with an even field list, so an entry that
 * is not that shape is a reply this reader cannot describe, and inventing a row for it would report fields the server
 * never sent.
 */
function streamEntries(count: number): ListShape {
  /** The cell of each field, first seen first; the id's is 0. */
  const cellOf = new Map<string, number>();
  let headers = [STREAM_ID_COLUMN];
  return {
    get fields() {
      const later = [...cellOf.keys()].slice(headers.length - 1);
      if (later.length > 0) {
        const names = later.map((field) => (field === STREAM_ID_COLUMN ? STREAM_ID_FIELD_COLUMN : field));
        headers = uniqueFieldNames([...headers, ...names]);
      }
      return headers;
    },
    rowCount: count,
    widens: true,
    element(entry) {
      if (!Array.isArray(entry) || !Array.isArray(entry[1]) || entry[0] === undefined || entry[0] === null) {
        throw new Error(`Malformed stream entry: expected [id, [field, value, ...]], received ${described(entry)}`);
      }
      const values = entry[1] as readonly unknown[];
      if (values.length % 2 !== 0) {
        throw new Error(
          `Malformed stream entry ${described(entry[0])}: its field list has an odd length (${values.length})`,
        );
      }
      const names = values.filter((_, index) => index % 2 === 0).map(String);
      for (const name of names) if (!cellOf.has(name)) cellOf.set(name, cellOf.size + 1);
      const row = new Array<unknown>(cellOf.size + 1).fill("");
      row[0] = String(entry[0]);
      for (const [index, name] of names.entries()) row[cellOf.get(name)!] = String(values[index * 2 + 1]);
      return row;
    },
  };
}

/**
 * `SCAN` and its siblings answer `[cursor, elements]`, and the cursor is not a
 * data row: every row carries it in its own column, so the next call can be
 * written from any of them.
 *
 * A page with no elements still answers one row. A non-zero cursor with no keys
 * is a real reply, and the cursor column exists to be read - a zero-row reply
 * would hide the one value the reader needs to continue the walk.
 *
 * An element list that does not fill its columns raises rather than leaving a
 * blank cell: `HSCAN` and `ZSCAN` answer pairs, so an odd list is a reply this
 * reader cannot describe.
 */
function cursorPage(command: string, columns: readonly string[]): ListShape {
  const width = columns.length - 1;
  let cursor: string | undefined;
  let rowCount = 0;
  /** How many elements of the page are still to come, once its list began or something else stood in its place. */
  let left: number | undefined;
  let cells: string[] = [];
  return {
    fields: columns,
    get rowCount() {
      return rowCount;
    },
    opens(count) {
      if (cursor === undefined || left !== undefined) return false;
      if (count % width !== 0) {
        throw new Error(`Malformed ${command} reply: ${count} elements do not fill ${width} columns`);
      }
      rowCount = count / width;
      left = count;
      return true;
    },
    element(item) {
      if (cursor === undefined) {
        cursor = String(item);
        return undefined;
      }
      // Nothing beside the cursor and the page's list is an element of it.
      left ??= 0;
      if (left === 0) return undefined;
      left -= 1;
      cells.push(String(item));
      if (cells.length < width) return undefined;
      const row = [cursor, ...cells];
      cells = [];
      return row;
    },
    last: () =>
      rowCount > 0 ? undefined : [cursor, ...columns.slice(1).map((_, at) => (at === 0 ? "(empty list)" : ""))],
  };
}

/** The shape of a command's list of `count` elements, read by the command that asked for it (#1454). */
function listShape(command: string, args: readonly string[], count: number): ListShape {
  // The commands whose flat list is really pairs, never guessed from the values. `HGETALL` is the pre-existing case
  // here; its columns are unchanged.
  const pairColumns = flatPairColumns(command, args);
  if (pairColumns && count % 2 === 0) return pairList(count, pairColumns);
  // `XRANGE`/`XREVRANGE` answer one `[id, [field, value, ...]]` entry per row.
  if (command === "XRANGE" || command === "XREVRANGE") return streamEntries(count);
  // `SCAN` and its siblings answer `[cursor, elements]`. A plain list would make the cursor a row of its own and the
  // elements one JSON string, which is not the shape the reply has (#1454).
  const scanColumns = scanReplyColumns(command, args);
  return scanColumns ? cursorPage(command, scanColumns) : plainList(count);
}

/**
 * The rows of the one reply of `command`, in the grid's shape: nil, an empty list, a pair list, stream entries, a
 * cursor page, a plain list, an integer, INFO's sections, or one cell.
 */
export class ReplyRows implements ReplySink {
  /** The columns and the count of a reply that is no list, or an empty one. */
  private fixed: { readonly fields: readonly string[]; readonly rowCount: number } | undefined;
  private shape: ListShape | undefined;
  /** How many of the reply's lists have not ended whose elements `shape` takes: its own, and a cursor page's second. */
  private depth = 0;
  /** An element that is a list, until its end. */
  private nested: ReplyBuilder | NestedJson | undefined;
  /** What the row being made takes so far. */
  private bytes = 0;
  /** What the value that comes next takes of the reply. */
  private coming = 0;

  constructor(
    private readonly command: string,
    private readonly args: readonly string[],
    private readonly taker: RowTaker,
  ) {}

  /**
   * The result's columns: all of them once the reply ended, before that those of the rows so far, and none where the
   * reply does not say them yet. A column keeps its name once it was read here.
   */
  get fields(): readonly string[] {
    return (this.fixed ?? this.shape)?.fields ?? [];
  }

  /** The grid's count of the rows of the whole reply, known before the first of them. */
  get rowCount(): number {
    return (this.fixed ?? this.shape)?.rowCount ?? 0;
  }

  /** Whether a later row may add columns, so a row has as many cells as there were columns by then. */
  get widens(): boolean {
    return this.shape?.widens === true && this.fixed === undefined;
  }

  list(count: number): void {
    if (this.nested !== undefined) return this.nest(this.nested, count);
    if (this.shape === undefined) {
      this.shape = listShape(this.command, this.args, count);
      this.depth = 1;
      if (count === 0) this.one("(empty list)", 0);
      return;
    }
    if (this.depth === 1 && this.shape.opens?.(count)) {
      this.depth = 2;
      return;
    }
    this.nest(this.shape.json === true ? new NestedJson() : new ReplyBuilder(), count);
  }

  listEnd(): void {
    const { nested } = this;
    if (nested !== undefined) {
      nested.listEnd();
      if (!nested.whole) return;
      this.nested = undefined;
      this.element(nested instanceof NestedJson ? nested.text() : decodeReply(nested.reply));
      return;
    }
    this.depth -= 1;
    if (this.depth > 0 || this.fixed !== undefined) return;
    this.push(this.shape?.last?.());
  }

  wants(bytes: number): boolean {
    // INFO's rows are counted only once its text was read, so its answer cannot begin before that.
    if (this.shape === undefined && this.command !== "INFO") this.fixed = { fields: ["result"], rowCount: 1 };
    this.coming = bytes;
    return this.goesOn(bytes);
  }

  value(value: ReplyValue): void {
    if (this.nested instanceof NestedJson) return this.write(this.nested, decodeReply(value));
    this.bytes += this.coming;
    if (this.nested !== undefined) this.nested.value(value);
    else if (this.shape !== undefined) this.element(decodeReply(value));
    else this.only(decodeReply(value));
  }

  /** A list begins that is an element, or a part of one. */
  private nest(nested: ReplyBuilder | NestedJson, count: number): void {
    this.nested = nested;
    nested.list(count);
    if (nested instanceof NestedJson) {
      this.bytes += "[],".length;
      this.goesOn(count * JSON_ELEMENT_BYTES);
    } else {
      this.bytes += count * VALUE_BYTES;
      this.goesOn(0);
    }
  }

  /** Writes a value in a list that is shown as JSON. A text is measured first: a control character takes six bytes. */
  private write(nested: NestedJson, value: unknown): void {
    if (typeof value !== "string") {
      const json = stringifyReply(value);
      this.bytes += json.length + 1;
      nested.element(json);
      return;
    }
    const bytes = encodedRowBytes([value]);
    if (!this.goesOn(bytes)) return;
    this.bytes += bytes;
    nested.element(JSON.stringify(value));
  }

  /** Whether to read on in the row being made, which takes `more` bytes beside what it has. */
  private goesOn(more: number): boolean {
    const bytes = this.bytes + more;
    return bytes < BATCH_MAX_BYTES || this.taker.large(bytes);
  }

  private element(value: unknown): void {
    this.push(this.shape?.element(value));
  }

  private push(row: readonly unknown[] | undefined): void {
    if (row === undefined) return;
    this.taker.row(row, this.bytes + row.length * CELL_BYTES);
    this.bytes = 0;
  }

  /** The row of a reply that is one cell. */
  private one(result: string, rowCount: number): void {
    this.fixed = { fields: ["result"], rowCount };
    this.push([result]);
  }

  /** The reply is `value`, and no list. */
  private only(value: unknown): void {
    if (value === null) return this.one("(nil)", 0);
    if (typeof value !== "string") return this.one(`(integer) ${String(value)}`, 1);
    if (this.command !== "INFO") return this.one(value, 1);
    const { fields, rows, rowCount } = parseInfoResult(value);
    this.fixed = { fields, rowCount };
    for (const row of rows) this.push(fields.map((field) => row[field]));
  }
}

/** INFO as one row per `key:value` line, under the `# Section` it follows: a typed `INFO`, and the server info run. */
export function parseInfoResult(info: string): RedisCommandResult {
  const rows: Record<string, unknown>[] = [];
  let currentSection = "";

  for (const line of info.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      currentSection = trimmed.replace("# ", "");
      continue;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      rows.push({
        section: currentSection,
        key: trimmed.substring(0, colonIdx),
        value: trimmed.substring(colonIdx + 1),
      });
    }
  }

  return { rows, fields: ["section", "key", "value"], rowCount: rows.length };
}
