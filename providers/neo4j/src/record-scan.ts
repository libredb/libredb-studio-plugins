/**
 * One large Bolt record, read cell by cell as its bytes come.
 *
 * The driver makes an object of every value of a record before anyone sees the first: a number of one byte on the wire
 * takes about 60 bytes then, so a list of millions of them, which the cell bound replaces by its size (record-values.ts),
 * would stand in memory only to be measured. `RecordScan` reads the record before the driver does. It counts what each
 * cell's JSON takes at the least, and once a cell is certain to be replaced it drops the cell's bytes as they come. The
 * record it then answers has a structure with the signature `WITHHELD` in such a cell's place, which holds the reason
 * and the size, and every other cell byte for byte.
 *
 * A ROW is bounded too, by what a page can hold and by the number of its values: past either its largest cells are
 * withheld in the same way until the rest fits. Without that such a row could not be answered at all. A row of more than
 * `MAX_ROW_CELLS` cells is refused, so one always fits once enough of its cells are withheld.
 *
 * PackStream (https://neo4j.com/docs/bolt/current/packstream/) writes each value behind a marker that says its type and
 * its size, or how many values it holds, and those follow it. So the scan needs no recursion, only how many values are
 * still to come at each open level.
 */
import { PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { GraphClientError } from "./client";

/** A top-level cell whose converted JSON is longer than this, in UTF-8 bytes, is replaced. */
export const MAX_CELL_JSON_BYTES = 1048576;
/** A top-level cell whose converted JSON nests arrays and objects deeper than this is replaced. */
export const MAX_CELL_DEPTH = 32;
/** The most one row may take, as its JSON and on the wire: a larger one fits no page. */
export const MAX_ROW_BYTES = PAGE_MAX_BYTES;
/**
 * The most values one row may hold, map keys counted, a map that holds something as `MAP_VALUES` and a byte array as
 * `byteArrayValues` says. Read by the driver and converted, one of them takes up to 210 bytes on Node.js 24, so such a
 * row takes about 130 MB at the most. A list of numbers whose JSON is within `MAX_CELL_JSON_BYTES` never comes to it
 * alone: it holds 524,288.
 */
export const MAX_ROW_VALUES = 600_000;
/**
 * What a map that holds something counts as, beside its keys and its values: with one key it takes up to 350 bytes, and
 * the driver's and the converted one stand in memory together.
 */
export const MAP_VALUES = 3;
/**
 * What a byte array of `length` bytes counts as. The driver's object for one takes several hundred bytes however short it
 * is, and the list that is made of it eight for each of its bytes.
 */
export function byteArrayValues(length: number): number {
  return 3 + Math.ceil(length / 16);
}
/** The most cells one row may have, which is the most columns of a result: the scan keeps an object for each. */
export const MAX_ROW_CELLS = 10_000;

/** The signature of the structure in a withheld cell's place. No server sends it: Bolt's structures have letters. */
export const WITHHELD = 0;
/** Why a cell was replaced: its JSON is too large, it nests too deeply, or its row was too large. */
export type Replaced = "size" | "depth" | "row";
/** The reasons, each at the number the structure holds for it. */
export const WITHHELD_REASONS: readonly Replaced[] = ["size", "depth", "row"];

/** About what the text in a replaced cell's place takes in its row. */
const REPLACEMENT_BYTES = 64;

const RECORD_HEAD = Buffer.of(0xb1, 0x71);
const ROW_TOO_WIDE = `The server sent a row of more than ${MAX_ROW_CELLS} values, so the connection was closed`;

const NODE = 0x4e;
const RELATIONSHIP = 0x52;
const UNBOUND_RELATIONSHIP = 0x72;
const PATH = 0x50;
const POINT_2D = 0x58;
const POINT_3D = 0x59;
/** The structures whose JSON holds the JSON of their fields; the names it writes them under outweigh the ids it omits. */
const GRAPH_STRUCTURES: ReadonlySet<number> = new Set([NODE, RELATIONSHIP, UNBOUND_RELATIONSHIP, PATH]);

/** One cell, as far as it came. */
interface Cell {
  /** Its bytes, none once it is withheld. */
  kept: Buffer[];
  /** How many bytes it came as. */
  bytes: number;
  /** What its JSON takes at the least. */
  json: number;
  values: number;
  deep: boolean;
  withheld: boolean;
}

type Kind = "null" | "boolean" | "integer" | "double" | "text" | "uuid" | "bytes" | "list" | "map" | "structure";

/** What a marker says of its value. */
interface Marker {
  readonly kind: Kind;
  /** The bytes of the marker with what stands right behind it: a number, a size, a structure's signature. */
  readonly head: number;
  /** The size the marker itself holds, or the number, of an integer that is one byte. */
  readonly own?: number;
}

function markerOf(byte: number): Marker | undefined {
  if (byte < 0x80) return { kind: "integer", head: 1, own: byte };
  if (byte >= 0xf0) return { kind: "integer", head: 1, own: byte - 256 };
  const own = byte & 0x0f;
  if (byte < 0x90) return { kind: "text", head: 1, own };
  if (byte < 0xa0) return { kind: "list", head: 1, own };
  if (byte < 0xb0) return { kind: "map", head: 1, own };
  if (byte < 0xc0) return { kind: "structure", head: 2, own };
  return WIDE_MARKERS.get(byte);
}

const WIDE_MARKERS: ReadonlyMap<number, Marker> = new Map<number, Marker>([
  [0xc0, { kind: "null", head: 1 }],
  [0xc1, { kind: "double", head: 9 }],
  [0xc2, { kind: "boolean", head: 1, own: 0 }],
  [0xc3, { kind: "boolean", head: 1, own: 1 }],
  [0xc8, { kind: "integer", head: 2 }],
  [0xc9, { kind: "integer", head: 3 }],
  [0xca, { kind: "integer", head: 5 }],
  [0xcb, { kind: "integer", head: 9 }],
  [0xcc, { kind: "bytes", head: 2 }],
  [0xcd, { kind: "bytes", head: 3 }],
  [0xce, { kind: "bytes", head: 5 }],
  [0xd0, { kind: "text", head: 2 }],
  [0xd1, { kind: "text", head: 3 }],
  [0xd2, { kind: "text", head: 5 }],
  [0xd4, { kind: "list", head: 2 }],
  [0xd5, { kind: "list", head: 3 }],
  [0xd6, { kind: "list", head: 5 }],
  [0xd8, { kind: "map", head: 2 }],
  [0xd9, { kind: "map", head: 3 }],
  [0xda, { kind: "map", head: 5 }],
  [0xdc, { kind: "structure", head: 3 }],
  [0xdd, { kind: "structure", head: 4 }],
  [0xe0, { kind: "uuid", head: 1, own: 16 }],
]);

const MARKERS: readonly (Marker | undefined)[] = Array.from({ length: 256 }, (_, byte) => markerOf(byte));

function markerAt(bytes: Buffer, at: number): Marker {
  const marker = MARKERS[bytes[at]!];
  // The driver's own words for it.
  if (marker === undefined) {
    throw new GraphClientError("query", `Unknown packed value with marker ${bytes[at]!.toString(16)}`);
  }
  return marker;
}

/** The size of the value at `at`: the one its marker holds, or the one that stands behind it. */
function sizeOf(marker: Marker, bytes: Buffer, at: number): number {
  if (marker.own !== undefined) return marker.own;
  const stated = marker.head - (marker.kind === "structure" ? 2 : 1);
  return bytes.readUIntBE(at + 1, stated);
}

/** What the JSON of the integer at `at` takes. */
function integerBytes(marker: Marker, bytes: Buffer, at: number): number {
  const { own, head } = marker;
  if (own !== undefined) return own < 0 ? (own > -10 ? 2 : 3) : own < 10 ? 1 : own < 100 ? 2 : 3;
  return head === 9 ? longBytes(bytes.readBigInt64BE(at + 1)) : String(bytes.readIntBE(at + 1, head - 1)).length;
}

/** The JSON of a 64 bit integer, which is written as a text where a double cannot hold it. */
function longBytes(value: bigint): number {
  const digits = value.toString().length;
  return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? digits : digits + 2;
}

/** The JSON of a double; one that is not finite is written as its name. */
function doubleBytes(value: number): number {
  return String(value).length + (Number.isFinite(value) ? 0 : 2);
}

/** What the commas between `count` values take. */
function commas(count: number): number {
  return Math.max(0, count - 1);
}

/** The levels a scan tells apart: one more than a cell may have, for the fields of a date at its deepest. */
const LEVELS_MAX = MAX_CELL_DEPTH + 1;

/** Lets go of a cell's bytes, for the text that replaces it. */
function withhold(cell: Cell): void {
  cell.withheld = true;
  cell.kept = [];
}

/** What `cell` takes in its row: its JSON or its bytes, whichever is more. */
function rowBytesOf(cell: Cell): number {
  return cell.withheld ? REPLACEMENT_BYTES : Math.max(cell.bytes, cell.json);
}

function rowValuesOf(cell: Cell): number {
  return cell.withheld ? 1 : cell.values;
}

/** The bytes the driver is handed for `cell`. */
function answered(cell: Cell): readonly Buffer[] {
  if (!cell.withheld) return cell.kept;
  const reason: Replaced = cell.deep ? "depth" : cell.json > MAX_CELL_JSON_BYTES ? "size" : "row";
  const structure = Buffer.of(0xb2, WITHHELD, WITHHELD_REASONS.indexOf(reason), 0xcb, 0, 0, 0, 0, 0, 0, 0, 0);
  // The count is the least the JSON takes, so the JSON is longer than one byte less.
  structure.writeBigInt64BE(BigInt(cell.json - 1), 4);
  return [structure];
}

/**
 * The cell of a row past its bounds to replace next: the largest by `measure`, and of two of one size the later one, so
 * a row keeps its first cells.
 */
export function nextWithheld<Of>(cells: readonly Of[], measure: (cell: Of) => number): Of {
  return cells.reduce((most, cell) => (measure(cell) >= measure(most) ? cell : most));
}

/** The scan of one record, from its first byte to its last. */
export class RecordScan {
  private readonly cells: Cell[] = [];
  /** The record's bytes before its first cell. */
  private head: Buffer | undefined;
  /** The cell being read. */
  private cell: Cell | undefined;
  /** How many values are still to come at each open level of the cell, those past `LEVELS_MAX` in the last one. */
  private readonly open: number[] = [];
  /** The level of an open structure whose fields its JSON does not show as they are, or 0. */
  private opaque = 0;
  /** How many bytes of a text are still to come. */
  private content = 0;
  /** What the cells that ended take in their row, and the values they hold. */
  private rowBytes = 1;
  private rowValues = 0;
  /** The bytes of a head that the last part cut. */
  private cut: Buffer = Buffer.alloc(0);

  /** Reads the record's next bytes. */
  write(part: Buffer): void {
    const bytes = this.cut.length === 0 ? part : Buffer.concat([this.cut, part]);
    this.cut = Buffer.alloc(0);
    let at = this.head === undefined ? this.readHead(bytes) : 0;
    /** Where the bytes of the cell being read begin. */
    let from = at;
    while (at < bytes.length) {
      if (this.content > 0) {
        const step = Math.min(this.content, bytes.length - at);
        this.content -= step;
        at += step;
      } else {
        const marker = markerAt(bytes, at);
        if (at + marker.head > bytes.length) {
          this.cut = Buffer.from(bytes.subarray(at));
          break;
        }
        this.cell ??= this.newCell();
        this.readValue(this.cell, marker, bytes, at);
        at += marker.head;
      }
      if (this.content === 0 && this.open.length === 0) {
        this.keep(bytes.subarray(from, at));
        this.endCell();
        from = at;
      }
    }
    if (this.cell !== undefined) this.keep(bytes.subarray(from, at));
  }

  /** What the record is known to take in its row, by the count that its bound goes by: a text counts from its head on. */
  get size(): number {
    return this.rowBytes + (this.cell === undefined ? 0 : rowBytesOf(this.cell) + 1);
  }

  /** How many values the record is known to hold, by the count that its bound goes by. */
  get values(): number {
    return this.rowValues + (this.cell === undefined ? 0 : rowValuesOf(this.cell));
  }

  /** The record the driver is handed, once all of it was written. */
  end(): Buffer {
    return Buffer.concat([this.head ?? this.cut, ...this.cells.flatMap(answered)]);
  }

  /** Reads what stands before the first cell, and answers where that one begins. */
  private readHead(bytes: Buffer): number {
    const list = RECORD_HEAD.length;
    const marker = bytes.length > list ? markerAt(bytes, list) : undefined;
    if (marker === undefined || list + marker.head > bytes.length) {
      this.cut = bytes;
      return bytes.length;
    }
    if (sizeOf(marker, bytes, list) > MAX_ROW_CELLS) throw new GraphClientError("connection", ROW_TOO_WIDE);
    const at = list + marker.head;
    this.head = bytes.subarray(0, at);
    return at;
  }

  private newCell(): Cell {
    const cell = { kept: [], bytes: 0, json: 0, values: 0, deep: false, withheld: false };
    this.cells.push(cell);
    return cell;
  }

  /** Counts the value at `at`, whose head is there, and opens a level for the ones it holds. */
  private readValue(cell: Cell, marker: Marker, bytes: Buffer, at: number): void {
    const { open } = this;
    const level = open.length;
    if (level > 0) open[level - 1]! -= 1;
    /** What its own JSON takes, without that of the values it holds. */
    let json = 0;
    let holds = 0;
    /** Whether it is an array or an object of the JSON, which the depth bound counts. */
    let nests = false;
    /** Whether its JSON does not show its fields as they are. */
    let opaque = false;
    switch (marker.kind) {
      case "null":
        json = 4;
        break;
      case "boolean":
        json = marker.own === 1 ? 4 : 5;
        break;
      case "integer":
        json = integerBytes(marker, bytes, at);
        break;
      case "double":
        json = doubleBytes(bytes.readDoubleBE(at + 1));
        break;
      case "text":
      case "uuid":
        this.content = sizeOf(marker, bytes, at);
        json = this.content + 2;
        break;
      case "bytes":
        // A list of numbers, each of one digit at the least.
        this.content = sizeOf(marker, bytes, at);
        json = 2 + this.content + commas(this.content);
        nests = true;
        cell.values += byteArrayValues(this.content) - 1;
        break;
      case "list":
        holds = sizeOf(marker, bytes, at);
        json = 2 + commas(holds);
        nests = true;
        break;
      case "map":
        // Its keys and its values, a colon or a comma between each two.
        holds = 2 * sizeOf(marker, bytes, at);
        json = 2 + commas(holds);
        nests = true;
        if (holds > 0) cell.values += MAP_VALUES - 1;
        break;
      case "structure": {
        holds = sizeOf(marker, bytes, at);
        const signature = bytes[at + marker.head - 1]!;
        opaque = !GRAPH_STRUCTURES.has(signature);
        nests = signature === POINT_2D || signature === POINT_3D;
        // Two quotes, or two brackets.
        if (opaque) json = 2;
      }
    }
    cell.values += 1;
    if (this.opaque === 0) {
      cell.json += json;
      cell.deep ||= nests && level >= MAX_CELL_DEPTH;
    }
    if (holds > 0) {
      if (level < LEVELS_MAX) open.push(holds);
      else open[level - 1]! += holds;
      if (opaque && this.opaque === 0) this.opaque = open.length;
    }
    while (open.length > 0 && open[open.length - 1] === 0) {
      if (open.length === this.opaque) this.opaque = 0;
      open.pop();
    }
  }

  /** Takes bytes of the cell being read, and lets go of all it has once it is certain to be replaced. */
  private keep(bytes: Buffer): void {
    const cell = this.cell!;
    cell.bytes += bytes.length;
    if (cell.withheld) return;
    cell.kept.push(bytes);
    if (cell.deep || cell.json > MAX_CELL_JSON_BYTES || cell.bytes > MAX_ROW_BYTES) withhold(cell);
  }

  /** Counts the cell that ended to its row, and withholds the row's largest cells until it is within its bounds. */
  private endCell(): void {
    const cell = this.cell!;
    this.cell = undefined;
    // A comma, or the row's brackets.
    this.rowBytes += rowBytesOf(cell) + 1;
    this.rowValues += rowValuesOf(cell);
    while (this.rowBytes > MAX_ROW_BYTES) this.withholdLargest(rowBytesOf);
    while (this.rowValues > MAX_ROW_VALUES) this.withholdLargest(rowValuesOf);
  }

  /** Withholds the next cell by `measure` (`nextWithheld`). */
  private withholdLargest(measure: (cell: Cell) => number): void {
    const largest = nextWithheld(this.cells, measure);
    this.rowBytes -= rowBytesOf(largest);
    this.rowValues -= rowValuesOf(largest);
    withhold(largest);
    this.rowBytes += rowBytesOf(largest);
    this.rowValues += rowValuesOf(largest);
  }
}
