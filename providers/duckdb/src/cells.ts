/**
 * The cells of a chunk's columns, read straight from the driver's vectors: with ./driver.ts and ./run.ts the seam that
 * knows `@duckdb/node-api`.
 *
 * A cell is read in one of two ways, by the same walk. As a value it is what the driver's JSON converter answers for it.
 * As a text it is what `JSON.stringify` writes of that value, written without the value being made, for a row that has
 * too many items to make values of. What a row takes is measured before either, from the lengths of its lists and the
 * types of its columns alone.
 *
 * The driver's own way to a nested value makes an object of its own for every list and struct in it, and the converter
 * makes a second one of each. And its vectors keep every text, blob and the like that they were asked for. So the lists
 * and structs are walked here, and a value that was read is taken out of its vector again. The driver has no public way
 * to some of what this needs, which is read by name; tests/integration/cells.test.ts holds the driver to it.
 */
import type {
  DuckDBArrayVector,
  DuckDBBlobVector,
  DuckDBListVector,
  DuckDBMapVector,
  DuckDBStructType,
  DuckDBStructVector,
  DuckDBTupleVector,
  DuckDBUnionVector,
  DuckDBVariantVector,
  DuckDBVector,
} from "@duckdb/node-api";
import { ROW_MAX_PARTS, type TextInPieces } from "@libredb/provider-sdk/calls";
import { compactRecord } from "@libredb/provider-sdk/values";

/** What the reading of cells needs of the driver's module. */
export interface CellDriver {
  readonly DuckDBTypeId: typeof import("@duckdb/node-api").DuckDBTypeId;
  readonly DuckDBVariantValue: typeof import("@duckdb/node-api").DuckDBVariantValue;
  readonly JsonDuckDBValueConverter: typeof import("@duckdb/node-api").JsonDuckDBValueConverter;
}

/** What the values of a row take. */
export interface Size {
  /** The members of its lists and the keys of its documents, an empty list one: counted until they are too many. */
  items: number;
  /** About how many bytes, the ones of a text once it was read. */
  bytes: number;
}

/** The cells of one vector. `at` is a place in it. */
export interface Cells {
  /** Whether no cell is a list or a document, so that none adds to what `measure` counts. */
  readonly areScalars: boolean;
  /** Adds what the list or document at `at` takes without its texts: one item at least where there is one. */
  measure(at: number, size: Size): void;
  /** The value at `at`. Adds what its texts take. */
  value(at: number, size: Size): unknown;
  /** Writes the value at `at` as JSON, and no more of it once the text is too long. */
  write(at: number, text: TextInPieces): void;
}

/** About what the place of a value in its row, its list or its document takes, whatever the value holds. */
export const PLACE_BYTES = 8;

/** What the values themselves take beside their places (measured on Node 24 and on Bun). */
const LIST_BYTES = 48;
const DOCUMENT_BYTES = 64;
/** A document with a number among its keys: these stand in a table of their own. */
const NUMBERED_DOCUMENT_BYTES = 352;
const NUMBERED_KEY_BYTES = 40;
const INTERVAL_BYTES = 96;
const NESTED_TEXT_BYTES = 24;

/** Whether a row may have more items than it has. One that may not is measured no further. */
const mayHaveMore = ({ items }: Size): boolean => items <= ROW_MAX_PARTS;

/** The array in which a vector of texts, blobs and the like keeps what it was asked for. */
const keptBy = (vector: DuckDBVector): unknown[] | undefined => (vector as { itemCache?: unknown[] }).itemCache;

/** Which cells of a vector are not NULL. */
interface Validity {
  itemValid(at: number): boolean;
}

/** Whether a key is a number, or begins as one. */
const NUMBERED = /^\d/;

/** The place of each of `keys` by its key, in the order in which a document has them: the numbers among them first. */
function placesOf(keys: readonly string[]): [key: string, place: number][] {
  return Object.entries(compactRecord(keys.map((key, place) => [key, place])));
}

/** Cells that are no lists and no documents. Each text of a list or a document takes `textBytes` beside its characters. */
function scalars(vector: DuckDBVector, driver: CellDriver, textBytes: number): Cells {
  const { type } = vector;
  const toJson = driver.JsonDuckDBValueConverter;
  const kept = keptBy(vector);
  const read = (at: number): unknown => {
    const held = vector.getItem(at);
    if (kept !== undefined) kept[at] = undefined;
    return toJson(held, type, toJson);
  };
  return {
    areScalars: true,
    measure: () => {},
    value(at, size) {
      const value = read(at);
      if (typeof value === "string") size.bytes += textBytes + 2 * value.length;
      else if (typeof value === "object" && value !== null) size.bytes += INTERVAL_BYTES;
      return value;
    },
    write: (at, text) => text.add(JSON.stringify(read(at))),
  };
}

/** Where the members of a list stand among the cells of all lists' members. */
interface Span {
  readonly from: number;
  readonly length: number;
}

/** Lists: the members of the one at `at` are the ones `spanOf` says of `members`, or it is null where that says none. */
function lists(members: Cells, spanOf: (at: number) => Span | null): Cells {
  return {
    areScalars: false,
    measure(at, size) {
      const span = spanOf(at);
      if (span === null) return;
      size.items += Math.max(1, span.length);
      size.bytes += LIST_BYTES + PLACE_BYTES * span.length;
      if (members.areScalars) return;
      const end = span.from + span.length;
      for (let member = span.from; member < end && mayHaveMore(size); member += 1) members.measure(member, size);
    },
    value(at, size) {
      const span = spanOf(at);
      if (span === null) return null;
      // Of its length from the start: a list that grows by its members keeps room for more.
      const list = new Array<unknown>(span.length);
      for (let member = 0; member < span.length; member += 1) list[member] = members.value(span.from + member, size);
      return list;
    },
    write(at, text) {
      const span = spanOf(at);
      if (span === null) return text.add("null");
      text.add("[");
      for (let member = 0; member < span.length && !text.isTooLong; member += 1) {
        if (member > 0) text.add(",");
        members.write(span.from + member, text);
      }
      text.add("]");
    },
  };
}

/** Lists of as many members as there are `columns`, each member in its own of them. */
function tuples(validity: Validity, columns: readonly Cells[]): Cells {
  return {
    areScalars: false,
    measure(at, size) {
      if (!validity.itemValid(at)) return;
      size.items += columns.length;
      size.bytes += LIST_BYTES + PLACE_BYTES * columns.length;
      for (const column of columns) column.measure(at, size);
    },
    value: (at, size) => (validity.itemValid(at) ? columns.map((column) => column.value(at, size)) : null),
    write(at, text) {
      if (!validity.itemValid(at)) return text.add("null");
      text.add("[");
      for (const [place, column] of columns.entries()) {
        if (place > 0) text.add(",");
        column.write(at, text);
      }
      text.add("]");
    },
  };
}

/** Documents of the same `keys`, the values of each in its own of `columns`. */
function documents(keys: readonly string[], columns: readonly Cells[], isThere: (at: number) => boolean): Cells {
  const places = placesOf(keys);
  const isNumbered = keys.some((key) => NUMBERED.test(key));
  const bytes =
    (isNumbered ? NUMBERED_DOCUMENT_BYTES : DOCUMENT_BYTES) +
    (isNumbered ? NUMBERED_KEY_BYTES : PLACE_BYTES) * keys.length;
  const nested = columns.filter(({ areScalars }) => !areScalars);
  return {
    areScalars: false,
    measure(at, size) {
      if (!isThere(at)) return;
      size.items += Math.max(1, keys.length);
      size.bytes += bytes;
      for (const column of nested) column.measure(at, size);
    },
    value(at, size) {
      if (!isThere(at)) return null;
      return compactRecord(keys.map((key, place) => [key, columns[place]!.value(at, size)]));
    },
    write(at, text) {
      if (!isThere(at)) return text.add("null");
      text.add("{");
      for (const [index, [key, place]] of places.entries()) {
        text.add(`${index === 0 ? "" : ","}${JSON.stringify(key)}:`);
        columns[place]!.write(at, text);
      }
      text.add("}");
    },
  };
}

/** The values of a union, each `{ tag, value }`. */
function unions(vector: DuckDBUnionVector, driver: CellDriver): Cells {
  const { memberTags } = vector.type;
  const columns: DuckDBStructVector = vector["structVector"];
  const members = memberTags.map((_, member) => cellsOf(columns.entryVectorAt(member + 1), driver));
  const memberAt = (at: number) => columns.getItemValue(at, 0) as number | null;
  const values: Cells = {
    areScalars: members.every(({ areScalars }) => areScalars),
    measure: (at, size) => members[memberAt(at)!]!.measure(at, size),
    value: (at, size) => members[memberAt(at)!]!.value(at, size),
    write: (at, text) => members[memberAt(at)!]!.write(at, text),
  };
  const tags: Cells = {
    areScalars: true,
    measure: () => {},
    value: (at) => memberTags[memberAt(at)!],
    write: (at, text) => text.add(JSON.stringify(memberTags[memberAt(at)!])),
  };
  return documents(["tag", "value"], [tags, values], (at) => memberAt(at) !== null);
}

/** The kinds of a VARIANT's nodes that hold others, as DuckDB numbers them. */
const VARIANT_NULL = 0;
const VARIANT_OBJECT = 29;
const VARIANT_ARRAY = 30;

/** One VARIANT, as the driver's own `decodeNode` is handed it: its nodes and their children stand from an offset on. */
interface VariantRow {
  readonly blob: Uint8Array;
  readonly view: DataView;
  readonly valuesOffset: number;
  readonly valuesLength: number;
  readonly childrenOffset: number;
  readonly childrenLength: number;
  readonly keysOffset: number;
  readonly keysLength: number;
}

/** The number that is written in groups of seven bits at `offset` of `view`, the lowest first, and where it ends. */
function varint(view: DataView, offset: number): { readonly value: number; readonly end: number } {
  let value = 0;
  let end = offset;
  for (let unit = 1; ; unit *= 128) {
    const byte = view.getUint8(end);
    end += 1;
    value += (byte & 0x7f) * unit;
    if (byte < 0x80) return { value, end };
  }
}

/**
 * VARIANTs, whose nodes stand in a list, each a scalar in a blob or a list or document of other nodes. The driver decodes
 * a scalar, and what its converter makes of one goes by the type it is told: it is told that of a VARIANT that is a
 * scalar and that of a member of a list with members of several types, and it guesses every other from the value.
 */
function variants(vector: DuckDBVariantVector, driver: CellDriver): Cells {
  const toJson = driver.JsonDuckDBValueConverter;
  const { type } = vector;
  const columns: DuckDBStructVector = vector["structVec"];
  const [keys, children, nodes] = [0, 1, 2].map((at) => columns.entryVectorAt(at) as DuckDBListVector) as [
    DuckDBListVector,
    DuckDBListVector,
    DuckDBListVector,
  ];
  const blobs = columns.entryVectorAt(3) as DuckDBBlobVector;
  const names = keys.childVector;
  const [keyAt, nodeAt] = [0, 1].map((at) => (children.childVector as DuckDBStructVector).entryVectorAt(at)) as [
    DuckDBVector<number>,
    DuckDBVector<number>,
  ];
  const [kinds, offsets] = [0, 1].map((at) => (nodes.childVector as DuckDBStructVector).entryVectorAt(at)) as [
    DuckDBVector<number>,
    DuckDBVector<number>,
  ];

  /** The row at `at`, or null where it is NULL. */
  function rowAt(at: number): VariantRow | null {
    const blob = columns.isItemValid(at) ? blobs.getItemBytes(at) : null;
    if (blob === null) return null;
    return {
      blob,
      view: new DataView(blob.buffer, blob.byteOffset, blob.byteLength),
      valuesOffset: nodes.getEntryOffset(at),
      valuesLength: nodes.getEntryLength(at),
      childrenOffset: children.getEntryOffset(at),
      childrenLength: children.getEntryLength(at),
      keysOffset: keys.getEntryOffset(at),
      keysLength: keys.getEntryLength(at),
    };
  }

  /** The names of the keys are kept by their vector as every text is, and taken out of it once their row was read. */
  function letGo({ keysOffset, keysLength }: VariantRow): void {
    keptBy(names)?.fill(undefined, keysOffset, keysOffset + keysLength);
  }

  const kindOf = (row: VariantRow, node: number) => kinds.getItem(row.valuesOffset + node);

  function scalar(row: VariantRow, node: number, isTold: boolean): unknown {
    const { value, type: own } = vector["decodeNode"](node, row);
    return toJson(new driver.DuckDBVariantValue(value, isTold ? own : undefined), type, toJson);
  }

  /** Where the children of a list or a document stand. */
  function childrenOf(row: VariantRow, node: number): Span {
    const count = varint(row.view, offsets.getItem(row.valuesOffset + node)!);
    if (count.value === 0) return { from: row.childrenOffset, length: 0 };
    const first = varint(row.view, count.end).value;
    vector["checkChildrenSlice"](first, count.value, row);
    return { from: row.childrenOffset + first, length: count.value };
  }

  /** Whether the members of a list are of several types, NULL being of every type. */
  function isMixed(row: VariantRow, { from, length }: Span): boolean {
    let first: number | undefined;
    for (let child = from; child < from + length; child += 1) {
      const kind = kindOf(row, nodeAt.getItem(child)!)!;
      if (kind === VARIANT_NULL) continue;
      first ??= kind;
      if (kind !== first) return true;
    }
    return false;
  }

  const keysOf = (row: VariantRow, { from, length }: Span) =>
    Array.from({ length }, (_, child) => names.getItem(row.keysOffset + keyAt.getItem(from + child)!) as string);

  function valueOf(row: VariantRow, node: number, isTold: boolean, size: Size): unknown {
    const kind = kindOf(row, node);
    if (kind === VARIANT_ARRAY) {
      const span = childrenOf(row, node);
      const areTold = isMixed(row, span);
      const list = new Array<unknown>(span.length);
      for (let child = 0; child < span.length; child += 1) {
        list[child] = valueOf(row, nodeAt.getItem(span.from + child)!, areTold, size);
      }
      return list;
    }
    if (kind === VARIANT_OBJECT) {
      const span = childrenOf(row, node);
      return compactRecord(
        keysOf(row, span).map((key, child) => [key, valueOf(row, nodeAt.getItem(span.from + child)!, false, size)]),
      );
    }
    const value = scalar(row, node, isTold);
    if (typeof value === "string") size.bytes += NESTED_TEXT_BYTES + 2 * value.length;
    else if (typeof value === "object" && value !== null) size.bytes += INTERVAL_BYTES;
    return value;
  }

  function writeNode(row: VariantRow, node: number, isTold: boolean, text: TextInPieces): void {
    const kind = kindOf(row, node);
    if (kind === VARIANT_ARRAY) {
      const span = childrenOf(row, node);
      const areTold = isMixed(row, span);
      text.add("[");
      for (let child = 0; child < span.length && !text.isTooLong; child += 1) {
        if (child > 0) text.add(",");
        writeNode(row, nodeAt.getItem(span.from + child)!, areTold, text);
      }
      return text.add("]");
    }
    if (kind === VARIANT_OBJECT) {
      const span = childrenOf(row, node);
      text.add("{");
      for (const [index, [key, child]] of placesOf(keysOf(row, span)).entries()) {
        if (text.isTooLong) return;
        text.add(`${index === 0 ? "" : ","}${JSON.stringify(key)}:`);
        writeNode(row, nodeAt.getItem(span.from + child)!, false, text);
      }
      return text.add("}");
    }
    text.add(JSON.stringify(scalar(row, node, isTold)));
  }

  return {
    areScalars: false,
    measure(at, size) {
      if (!columns.isItemValid(at)) return;
      const from = nodes.getEntryOffset(at);
      const length = nodes.getEntryLength(at);
      const root = kinds.getItem(from);
      if (root !== VARIANT_ARRAY && root !== VARIANT_OBJECT) return;
      size.items += length;
      size.bytes += PLACE_BYTES * length;
      for (let node = from; node < from + length && mayHaveMore(size); node += 1) {
        const kind = kinds.getItem(node);
        if (kind === VARIANT_ARRAY) size.bytes += LIST_BYTES;
        if (kind === VARIANT_OBJECT) size.bytes += NUMBERED_DOCUMENT_BYTES;
      }
    },
    value(at, size) {
      const row = rowAt(at);
      if (row === null) return null;
      const value = valueOf(row, 0, true, size);
      letGo(row);
      return value;
    },
    write(at, text) {
      const row = rowAt(at);
      if (row === null) return text.add("null");
      writeNode(row, 0, true, text);
      letGo(row);
    },
  };
}

/** The cells of `vector`, which is a chunk's own or the one of the members of its lists, and no slice of one. */
export function cellsOf(vector: DuckDBVector, driver: CellDriver, textBytes = NESTED_TEXT_BYTES): Cells {
  const ids = driver.DuckDBTypeId;
  switch (vector.type.typeId) {
    case ids.LIST: {
      const list = vector as DuckDBListVector;
      const validity: Validity = list["validity"];
      return lists(cellsOf(list.childVector, driver), (at) =>
        validity.itemValid(at) ? { from: list.getEntryOffset(at), length: list.getEntryLength(at) } : null,
      );
    }
    case ids.ARRAY: {
      const array = vector as DuckDBArrayVector;
      const validity: Validity = array["validity"];
      const { length } = array.type;
      return lists(cellsOf(array["childData"], driver), (at) =>
        validity.itemValid(at) ? { from: at * length, length } : null,
      );
    }
    // A list of documents, each a key and its value.
    case ids.MAP:
      return cellsOf((vector as DuckDBMapVector)["listVector"], driver);
    case ids.STRUCT: {
      if ((vector.type as DuckDBStructType).isTuple) {
        const tuple = vector as DuckDBTupleVector;
        const members: DuckDBVector[] = tuple["entryVectors"];
        return tuples(
          tuple["validity"],
          members.map((member) => cellsOf(member, driver)),
        );
      }
      const struct = vector as DuckDBStructVector;
      const { entryNames } = struct.type;
      return documents(
        entryNames,
        entryNames.map((_, entry) => cellsOf(struct.entryVectorAt(entry), driver)),
        (at) => struct.isItemValid(at),
      );
    }
    case ids.UNION:
      return unions(vector as DuckDBUnionVector, driver);
    case ids.VARIANT:
      return variants(vector as DuckDBVariantVector, driver);
    default:
      return scalars(vector, driver, textBytes);
  }
}
