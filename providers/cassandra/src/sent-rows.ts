/**
 * The rows of one response, held as the bytes the server sent and read one after the other as they are asked for.
 *
 * A LIST, A MAP OR A USER-DEFINED TYPE takes many times its bytes once it is a value, and how many times goes by its
 * items: a map of one entry in a list is 24 bytes here and 350 there. So the driver hands the rows over unread (its patch,
 * `sentRows`), and the values of a row are made as the row is read (`read`).
 *
 * A ROW OF MORE THAN `ROW_MAX_PARTS` ITEMS shows its collections as their JSON text. The items are counted in the bytes,
 * where each list, set and map says how many it has, so a row is counted whatever it takes, and no value is made of one
 * that has too many. The text is what `JSON.stringify` writes of the value a smaller row shows, made cell by cell:
 * `CellReader` reads each scalar for both. A float that is no number has no JSON, and stands there as the word that a
 * cell of its own shows, "NaN" or "Infinity".
 *
 * The bytes are read as the driver's own decoder reads them (cassandra-driver 4.10.0, lib/encoder.js), with its rules on
 * a null, an empty value and a value that ends early.
 */
import { randomInt } from "node:crypto";
import { PAGE_MAX_BYTES, ROW_MAX_PARTS, type TextInPieces, textInPieces } from "@libredb/provider-sdk/calls";
import { compactRecord, encodeValue } from "@libredb/provider-sdk/values";
import type { CassandraColumnType } from "./driver-transport";
import type { CassandraSentRows } from "./transport";

/** The connection's own decoder, the driver's `Encoder`, as far as it is read here. */
export interface CellDecoder {
  /** The bytes of a length in a list, a set or a map, by the protocol's version, and what reads one. */
  readonly collectionLengthSize: number;
  decodeCollectionLength(bytes: Buffer, offset: number): number;
  decode(bytes: Buffer | null, type: CassandraColumnType): unknown;
  /** The type a Java class name of the server's stands for. */
  parseFqTypeName(name: string): CassandraColumnType;
  /** The bytes of each item of a vector of `type`, or -1 where each has a length before it. */
  serializationSizeIfFixed(type: CassandraColumnType): number;
}

/** What reads a cell for the grid. */
interface CellReader {
  readonly decoder: CellDecoder;
  /** A decoded value as the package shows it. */
  readonly show: (value: unknown) => unknown;
}

/** The rows of a response as the driver hands them over (its patch, `sentRows`): the frame from the first of them on. */
export interface SentRowsBody {
  readonly body: Buffer;
  readonly encoder: CellDecoder;
}

/** The protocol's codes of the types that hold others. A vector has none of its own: it is a custom type. */
const CODE = { custom: 0x00, list: 0x20, map: 0x21, set: 0x22, udt: 0x30, tuple: 0x31 } as const;
const VECTOR_CLASS = "org.apache.cassandra.db.marshal.VectorType";

/** How many items of a list of bytes are written at once. */
const BYTES_WRITTEN = 4096;

/**
 * A type as it is walked: a scalar, or what its items are, of which `isFlat` says that they are scalars all. The shape of
 * an item is made for the first value of it: the driver knows not every type, and fails only for one that has a value.
 */
type Shape =
  { readonly kind: "scalar"; readonly type: CassandraColumnType } | (Collection & { readonly isFlat: boolean });
type Collection =
  | { readonly kind: "list"; readonly item: ShapeOf }
  | { readonly kind: "map"; readonly key: CassandraColumnType; readonly item: ShapeOf }
  | { readonly kind: "tuple"; readonly items: readonly ShapeOf[] }
  | { readonly kind: "udt"; readonly names: readonly string[]; readonly items: readonly ShapeOf[] }
  | { readonly kind: "vector"; readonly item: ShapeOf; readonly length: number; readonly itemBytes: number };
type ShapeOf = () => Shape;

/** A vector's type as the driver reads its class name: the type of its items and how many there are. */
const isVector = (type: CassandraColumnType): boolean => "customTypeName" in type && type.customTypeName === "vector";

/** Whether a value of `type` holds others, so that it has items. */
function isNested(type: CassandraColumnType): boolean {
  const { code, info } = type;
  if (code === CODE.custom) return isVector(type) || (typeof info === "string" && info.startsWith(VECTOR_CLASS));
  return code === CODE.list || code === CODE.map || code === CODE.set || code === CODE.udt || code === CODE.tuple;
}

function lazyShapeOf(type: CassandraColumnType, decoder: CellDecoder): ShapeOf {
  let shape: Shape | undefined;
  return () => (shape ??= shapeOf(type, decoder));
}

function shapeOf(type: CassandraColumnType, decoder: CellDecoder): Shape {
  const { code, info } = type;
  const lazy = (of: CassandraColumnType): ShapeOf => lazyShapeOf(of, decoder);
  switch (code) {
    case CODE.list:
    case CODE.set: {
      const item = info as CassandraColumnType;
      return { kind: "list", item: lazy(item), isFlat: !isNested(item) };
    }
    case CODE.map: {
      const [key, item] = info as [CassandraColumnType, CassandraColumnType];
      return { kind: "map", key, item: lazy(item), isFlat: !isNested(item) };
    }
    case CODE.tuple: {
      const items = info as CassandraColumnType[];
      return { kind: "tuple", items: items.map(lazy), isFlat: !items.some(isNested) };
    }
    case CODE.udt: {
      const { fields } = info as { fields: { name: string; type: CassandraColumnType }[] };
      const items = fields.map((field) => field.type);
      const names = fields.map(({ name }) => name);
      return { kind: "udt", names, items: items.map(lazy), isFlat: !items.some(isNested) };
    }
    case CODE.custom: {
      if (isVector(type)) {
        const [item, length] = info as [CassandraColumnType, number];
        const itemBytes = decoder.serializationSizeIfFixed(item);
        return { kind: "vector", item: lazy(item), length, itemBytes, isFlat: !isNested(item) };
      }
      if (isNested(type)) return shapeOf(decoder.parseFqTypeName(info as string), decoder);
    }
  }
  return { kind: "scalar", type };
}

/** The length before an item of a vector whose items differ in length: an unsigned vint, and how many bytes it takes. */
function vectorItemLength(bytes: Buffer, offset: number): { length: number; size: number } {
  const first = bytes.readUInt8(offset);
  // Each leading one bit stands for a byte after the first.
  const extra = Math.clz32(~(first << 24));
  let length = first & (0xff >> extra);
  for (let at = 1; at <= extra; at += 1) length = length * 256 + bytes.readUInt8(offset + at);
  return { length, size: extra + 1 };
}

/** What is told of each item of a cell: its bytes, null for a null. It answers whether the next one is wanted. */
type Visit = (bytes: Buffer | null, shape: ShapeOf, index: number) => boolean;

/** Tells `visit` each item of a list, a tuple, a vector or a user-defined type, but the fields that do not come. */
function eachItem(
  bytes: Buffer,
  shape: Exclude<Shape, { kind: "scalar" | "map" }>,
  decoder: CellDecoder,
  visit: Visit,
) {
  let offset = 0;
  if (shape.kind === "list") {
    const length = decoder.decodeCollectionLength(bytes, 0);
    offset = decoder.collectionLengthSize;
    for (let index = 0; index < length; index += 1) {
      const size = decoder.decodeCollectionLength(bytes, offset);
      offset += decoder.collectionLengthSize;
      if (!visit(bytes.subarray(offset, offset + size), shape.item, index)) return;
      offset += size;
    }
    return;
  }
  if (shape.kind === "vector") {
    for (let index = 0; index < shape.length; index += 1) {
      const { length, size } =
        shape.itemBytes === -1 ? vectorItemLength(bytes, offset) : { length: shape.itemBytes, size: 0 };
      offset += size;
      if (offset + length > bytes.length) throw new TypeError("Not enough bytes to decode the vector");
      if (!visit(bytes.subarray(offset, offset + length), shape.item, index)) return;
      offset += length;
    }
    if (offset !== bytes.length) throw new TypeError("Extra bytes found after decoding the vector");
    return;
  }
  for (const [index, item] of shape.items.entries()) {
    if (offset >= bytes.length) {
      // The value ends early: a tuple has a null there, and a user-defined type lacks the field.
      if (shape.kind === "udt" || !visit(null, item, index)) return;
      continue;
    }
    const size = bytes.readInt32BE(offset);
    offset += 4;
    if (!visit(size < 0 ? null : bytes.subarray(offset, offset + size), item, index)) return;
    offset += Math.max(size, 0);
  }
}

/** Where a key or a value of a map stands in the map's bytes; its length is -1 for a null. */
interface Span {
  readonly from: number;
  readonly length: number;
}

function spanAt(bytes: Buffer, offset: number, decoder: CellDecoder): Span {
  return {
    from: offset + decoder.collectionLengthSize,
    length: Math.max(decoder.decodeCollectionLength(bytes, offset), -1),
  };
}

const spanEnd = ({ from, length }: Span): number => from + Math.max(length, 0);

const bytesAt = (bytes: Buffer, { from, length }: Span): Buffer | null =>
  length < 0 ? null : bytes.subarray(from, from + length);

/** Tells `visit` where each entry of a map stands, by its key and its value. It answers whether the next one is wanted. */
function eachEntry(bytes: Buffer, decoder: CellDecoder, visit: (key: Span, value: Span, entry: number) => boolean) {
  const count = decoder.decodeCollectionLength(bytes, 0);
  let offset = decoder.collectionLengthSize;
  for (let entry = 0; entry < count; entry += 1) {
    const key = spanAt(bytes, offset, decoder);
    const value = spanAt(bytes, spanEnd(key), decoder);
    if (!visit(key, value, entry)) return;
    offset = spanEnd(value);
  }
}

/** What a collection's cell of these bytes holds; null where its value is that, as the driver reads an empty one too. */
function contentOf(bytes: Buffer, { kind }: Shape): Buffer | null {
  return bytes.length === 0 && kind !== "vector" ? null : bytes;
}

/** How many items a collection of these bytes says it has, or its type: of a user-defined type, how many it may have. */
function itemsOf(bytes: Buffer, shape: Exclude<Shape, { kind: "scalar" }>, decoder: CellDecoder): number {
  if (shape.kind === "list" || shape.kind === "map") return decoder.decodeCollectionLength(bytes, 0);
  return shape.kind === "vector" ? shape.length : shape.items.length;
}

/** How many items a cell of these bytes has, those in its items included, counted no further than past `limit`. */
function partsOf(cell: Buffer | null, of: ShapeOf, decoder: CellDecoder, limit: number): number {
  if (cell === null) return 0;
  const shape = of();
  const bytes = shape.kind === "scalar" ? null : contentOf(cell, shape);
  if (shape.kind === "scalar" || bytes === null) return 0;
  // An empty one is an item by itself: its bracket.
  let parts = Math.max(itemsOf(bytes, shape, decoder), 1);
  if (shape.isFlat || parts > limit) return parts;
  const add = (item: Buffer | null, itemShape: ShapeOf): boolean => {
    parts += partsOf(item, itemShape, decoder, limit - parts);
    return parts <= limit;
  };
  if (shape.kind === "map") eachEntry(bytes, decoder, (_, value) => add(bytesAt(bytes, value), shape.item));
  else eachItem(bytes, shape, decoder, add);
  return parts;
}

/** Whether `key` is an index: an object has these before its other keys, in the order of their numbers. */
const isIndex = (key: string): boolean => Number(key) < 2 ** 32 - 1 && String(Number(key) >>> 0) === key;

/**
 * The value the grid shows of a cell of these bytes. It is made in one go: the driver's own value of a map, and the one
 * the grid shows made of that, would stand here both at once.
 */
function valueOf(cell: Buffer | null, of: ShapeOf, reader: CellReader): unknown {
  if (cell === null) return null;
  const { decoder, show } = reader;
  const shape = of();
  if (shape.kind === "scalar") return show(decoder.decode(cell, shape.type));
  const bytes = contentOf(cell, shape);
  if (bytes === null) return null;
  if (shape.kind === "map") {
    const members: [string, unknown][] = [];
    eachEntry(bytes, decoder, (key, item) => {
      const name = String(decoder.decode(bytesAt(bytes, key), shape.key));
      members.push([name, valueOf(bytesAt(bytes, item), shape.item, reader)]);
      return true;
    });
    return compactRecord(members);
  }
  if (shape.kind === "udt") {
    const members: [string, unknown][] = [];
    eachItem(bytes, shape, decoder, (item, itemShape, index) => {
      members.push([shape.names[index]!, valueOf(item, itemShape, reader)]);
      return true;
    });
    return compactRecord(members);
  }
  const items = new Array<unknown>(itemsOf(bytes, shape, decoder));
  eachItem(bytes, shape, decoder, (item, itemShape, index) => {
    items[index] = valueOf(item, itemShape, reader);
    return true;
  });
  return items;
}

/** Where the hash of a key begins, so that no text can be written to have all its keys at one place. */
const HASH_SEED = randomInt(2 ** 32);

/** A hash of `key` of 32 bits: FNV-1a over its characters. */
function hashOf(key: string): number {
  let hash = HASH_SEED;
  for (let at = 0; at < key.length; at += 1) hash = Math.imul(hash ^ key.charCodeAt(at), 0x01000193);
  return (hash ^ (hash >>> 15)) >>> 0;
}

interface EntryOrder {
  readonly order: ArrayLike<number>;
  readonly last: ArrayLike<number>;
}
const ONE_ENTRY: EntryOrder = { order: [0], last: [0] };

/**
 * The entries an object has once each of `count` keys was set in it one after the other: in the order it has them, the
 * entry that set each key first (`order`), and by that entry the one that set it last, whose value it has (`last`). A map
 * may hold two keys of one name here, as two timestamps within a second are. The object itself is not made for it: it
 * takes 150 bytes for an entry of 16.
 */
function objectEntries(count: number, keyOf: (entry: number) => string): EntryOrder {
  if (count < 2) return count === 0 ? { order: [], last: [] } : ONE_ENTRY;
  /** A table of the keys by their hash, half empty at least: the first entry of each and one more, 0 where none is. */
  const table = new Uint32Array(2 ** Math.ceil(Math.log2(2 * count + 1)));
  const last = new Uint32Array(count);
  const order = new Uint32Array(count);
  /** The number of each key that is an index. */
  const numbers = new Float64Array(count);
  let indexes = 0;
  let others = count;
  for (let entry = 0; entry < count; entry += 1) {
    const key = keyOf(entry);
    let place = hashOf(key) % table.length;
    while (table[place] !== 0 && keyOf(table[place]! - 1) !== key) place = (place + 1) % table.length;
    if (table[place] === 0) {
      table[place] = entry + 1;
      if (isIndex(key)) {
        numbers[entry] = Number(key);
        order[indexes++] = entry;
      } else order[--others] = entry;
    }
    last[table[place]! - 1] = entry;
  }
  order.subarray(0, indexes).sort((a, b) => numbers[a]! - numbers[b]!);
  order.copyWithin(indexes, others, count);
  const taken = order.subarray(0, indexes + count - others);
  taken.subarray(indexes).reverse();
  return { order: taken, last };
}

/** Writes the JSON text of cells, as `JSON.stringify` writes what `reader` shows of them. */
class CellWriter {
  private readonly text: TextInPieces = textInPieces();

  constructor(private readonly reader: CellReader) {}

  /** The text of a cell of these bytes, which ends early only where it is longer than a page can show. */
  static textOf(bytes: Buffer, shape: ShapeOf, reader: CellReader): string {
    const writer = new CellWriter(reader);
    writer.write(bytes, shape);
    return writer.text.toString();
  }

  private write(cell: Buffer | null, of: ShapeOf): void {
    if (cell === null) {
      this.text.add("null");
      return;
    }
    const { decoder } = this.reader;
    const shape = of();
    if (shape.kind === "scalar") {
      this.scalar(this.reader.show(decoder.decode(cell, shape.type)));
      return;
    }
    const bytes = contentOf(cell, shape);
    if (bytes === null) this.text.add("null");
    else if (shape.kind === "map") this.map(bytes, shape);
    else if (shape.kind === "udt") this.udt(bytes, shape);
    else {
      this.text.add("[");
      eachItem(bytes, shape, decoder, (item, itemShape, index) => {
        if (index > 0) this.text.add(",");
        this.write(item, itemShape);
        return !this.text.isTooLong;
      });
      this.text.add("]");
    }
  }

  private scalar(value: unknown): void {
    if (Buffer.isBuffer(value)) {
      // By itself this would first make a list of its bytes.
      this.text.add('{"type":"Buffer","data":[');
      for (let at = 0; at < value.length && !this.text.isTooLong; at += BYTES_WRITTEN) {
        this.text.add(`${at > 0 ? "," : ""}${value.subarray(at, at + BYTES_WRITTEN).join(",")}`);
      }
      this.text.add("]}");
      return;
    }
    // As in a cell of its own, one out of JavaScript's range fails here. `JSON.stringify` would write a null.
    if (value instanceof Date) encodeValue(value);
    const isWord = typeof value === "number" && !Number.isFinite(value);
    this.text.add(JSON.stringify(isWord ? String(value) : value));
  }

  private map(bytes: Buffer, { key, item }: Extract<Shape, { kind: "map" }>): void {
    const { decoder } = this.reader;
    // No more than the bytes can have, whatever number stands there: reading past them fails.
    const most = Math.floor(bytes.length / (2 * decoder.collectionLengthSize));
    const starts = new Uint32Array(Math.min(decoder.decodeCollectionLength(bytes, 0), most));
    eachEntry(bytes, decoder, ({ from }, _, entry) => {
      starts[entry] = from - decoder.collectionLengthSize;
      return true;
    });
    const keyAt = (entry: number): Span => spanAt(bytes, starts[entry]!, decoder);
    const nameOf = (entry: number): string => String(decoder.decode(bytesAt(bytes, keyAt(entry)), key));
    const { order, last } = objectEntries(starts.length, nameOf);
    this.text.add("{");
    for (let at = 0; at < order.length && !this.text.isTooLong; at += 1) {
      const entry = order[at]!;
      this.text.add(`${at > 0 ? "," : ""}${JSON.stringify(nameOf(entry))}:`);
      this.write(bytesAt(bytes, spanAt(bytes, spanEnd(keyAt(last[entry]!)), decoder)), item);
    }
    this.text.add("}");
  }

  private udt(bytes: Buffer, shape: Extract<Shape, { kind: "udt" }>): void {
    const fields: (Buffer | null)[] = [];
    eachItem(bytes, shape, this.reader.decoder, (field) => {
      fields.push(field);
      return true;
    });
    // The object a smaller row shows, with where each value is found in its place.
    const places = compactRecord(fields.map((_, index) => [shape.names[index]!, index]));
    this.text.add("{");
    for (const [at, [name, index]] of Object.entries(places).entries()) {
      this.text.add(`${at > 0 ? "," : ""}${JSON.stringify(name)}:`);
      this.write(fields[index]!, shape.items[index]!);
    }
    this.text.add("}");
  }
}

export class SentRows implements CassandraSentRows {
  /** The places of the columns that a row read so far shows as text. */
  readonly textPlaces = new Set<number>();
  private body: Buffer;
  private readonly reader: CellReader;
  /** The columns whose cells have items. */
  private readonly nested: readonly number[];
  private readonly shapes: readonly ShapeOf[];
  /** Where the next row begins. */
  private at = 0;
  /** The cells of the row found last (`findRow`), and where it ends. */
  private readonly cells: (Buffer | null)[];
  private end = 0;

  /**
   * `left` rows are in `sent`, whose columns have the types `types`. `show` makes of a decoded value what the grid shows,
   * and `failure` what is thrown of the decoder's failure.
   */
  constructor(
    sent: SentRowsBody,
    public left: number,
    types: readonly CassandraColumnType[],
    show: (value: unknown) => unknown,
    private readonly failure: (error: unknown) => Error,
  ) {
    this.body = sent.body;
    this.reader = { decoder: sent.encoder, show };
    this.nested = types.flatMap((type, index) => (isNested(type) ? [index] : []));
    this.shapes = types.map((type) => lazyShapeOf(type, sent.encoder));
    this.cells = types.map(() => null);
  }

  /**
   * The next rows, as many as take `atMost` bytes together and one at least where any is left. None of them is held here.
   *
   * @throws The failure to read a cell.
   */
  read(atMost: number): unknown[][] {
    try {
      return this.next(atMost);
    } catch (error) {
      throw this.failure(error);
    }
  }

  private next(atMost: number): unknown[][] {
    const rows: unknown[][] = [];
    let taken = 0;
    while (this.left > 0) {
      this.findRow();
      const size = this.end - this.at;
      if (rows.length > 0 && taken + size > atMost) break;
      taken += size;
      this.at = this.end;
      this.left -= 1;
      rows.push(this.isHeavy() ? this.textRow() : this.cells.map((bytes, index) => this.value(bytes, index)));
    }
    this.cells.fill(null);
    if (this.left === 0) this.body = Buffer.alloc(0);
    return rows;
  }

  /** The values of every row left, whatever items they have, for a reader that bounds the response itself. */
  values(): unknown[][] {
    const rows: unknown[][] = [];
    for (; this.left > 0; this.left -= 1) {
      this.findRow();
      this.at = this.end;
      rows.push(this.cells.map((bytes, index) => this.value(bytes, index)));
    }
    return rows;
  }

  /** Finds the cells of the row that begins at `at`, and its end. */
  private findRow(): void {
    const { body, cells } = this;
    let offset = this.at;
    for (let index = 0; index < cells.length; index += 1) {
      const size = body.readInt32BE(offset);
      offset += 4;
      cells[index] = null;
      if (size < 0) continue;
      if (offset + size > body.length) throw new RangeError("Trying to access beyond buffer length");
      cells[index] = body.subarray(offset, offset + size);
      offset += size;
    }
    this.end = offset;
  }

  private value(bytes: Buffer | null, index: number): unknown {
    return valueOf(bytes, this.shapes[index]!, this.reader);
  }

  /** Whether the collections of the row found have more items together than values are made of. */
  private isHeavy(): boolean {
    let left = ROW_MAX_PARTS;
    for (const index of this.nested) {
      left -= partsOf(this.cells[index]!, this.shapes[index]!, this.reader.decoder, left);
      if (left < 0) return true;
    }
    return false;
  }

  /** The row found, each of its collections as its JSON text. */
  private textRow(): unknown[] {
    let length = 0;
    return this.cells.map((bytes, index) => {
      if (bytes === null || !this.nested.includes(index)) return this.value(bytes, index);
      const shape = this.shapes[index]!;
      if (contentOf(bytes, shape()) === null) return null;
      this.textPlaces.add(index);
      // The texts before are more than a page shows by themselves, so the host refuses the row as they stand.
      if (length > PAGE_MAX_BYTES) return "";
      const text = CellWriter.textOf(bytes, shape, this.reader);
      length += text.length;
      return text;
    });
  }
}
