/**
 * Arrays, maps and rows of a server that sends each of them as a text that holds JSON, and one inside another as a text
 * in that text (measured on Presto 0.300 and 0.287). Read by the type the column declares, they are the values another
 * server sends as JSON: a list for an array and for a row, an object for a map.
 *
 * Those of a row that have too many items together to be made values of stay the texts they came as, as they do where a
 * server sends JSON (`staysText` of the provider SDK). An item of a text in a text is seen only once the text around it
 * was read, so the items are counted while the row is.
 */
import { BATCH_MAX_BYTES, ROW_MAX_PARTS, staysText } from "@libredb/provider-sdk/calls";
import { compactRecord, quoteUnsafeIntegers } from "@libredb/provider-sdk/values";

/** How deep a cell is read. Each level of text doubles the escapes below it, so no answer comes near it. */
const MAX_LEVELS = 32;

/** How many items the containers of a row may have beside the ones that were read: fewer than none once it is too many. */
interface ItemsLeft {
  items: number;
}

/** The value of one cell, read from what the server sent for it. */
type CellReader = (cell: unknown, left: ItemsLeft) => unknown;

/**
 * A row with the values of its containers, or as it came where they have too many items, and then the places of the ones
 * that are texts go into `textPlaces`.
 */
export type RowReader = (row: readonly unknown[], textPlaces: Set<number>) => readonly unknown[];

/** The JSON `text` holds, or undefined where it holds none and once the row has too many items, which stops its reading. */
function parsed(text: string, left: ItemsLeft): unknown {
  if (left.items < 0 || staysText([text])) {
    left.items = -1;
    return undefined;
  }
  let held: unknown;
  try {
    held = JSON.parse(quoteUnsafeIntegers(text)) as unknown;
  } catch {
    return undefined;
  }
  if (typeof held === "object" && held !== null) {
    left.items -= Math.max(1, Array.isArray(held) ? held.length : Object.keys(held).length);
  }
  return held;
}

/**
 * The reader of the cells of a column of the type `signature` describes, or null for a type that holds no container,
 * whose cells are left as they came.
 *
 * Only what the type declares a container is parsed, so `[1, 2]` in an array of texts stays that text. A cell that does
 * not hold what its type says stays as it came too: one odd value fails no answer.
 */
function containerReader(signature: unknown, level = 0): CellReader | null {
  if (typeof signature !== "object" || signature === null || level >= MAX_LEVELS) return null;
  const { rawType, typeArguments } = signature as { rawType?: unknown; typeArguments?: unknown };
  if (rawType !== "array" && rawType !== "map" && rawType !== "row") return null;

  const readers = Array.isArray(typeArguments)
    ? typeArguments.map((argument) => containerReader(argument, level + 1))
    : [];
  return (cell, left) => {
    const read = (value: unknown, argument: number): unknown => readers[argument]?.(value, left) ?? value;
    const held = typeof cell === "string" ? parsed(cell, left) : cell;
    if (rawType === "map") {
      if (typeof held !== "object" || held === null || Array.isArray(held)) return cell;
      return compactRecord(Object.entries(held).map(([key, value]) => [key, read(value, 1)]));
    }
    if (!Array.isArray(held)) return cell;
    return held.map((value, at) => read(value, rawType === "row" ? at : 0));
  };
}

/** The reader of the rows of columns of the types `signatures` describe, or null where none of them holds a container. */
export function rowReader(signatures: readonly unknown[]): RowReader | null {
  const readers = signatures.map((signature) => containerReader(signature));
  if (readers.every((reader) => reader === null)) return null;
  return (row, textPlaces) => {
    const texts = row.flatMap((cell, place) =>
      typeof cell === "string" && readers[place] ? [{ place, bytes: Buffer.byteLength(cell) }] : [],
    );
    const isLarge = texts.reduce((sum, { bytes }) => sum + bytes, 0) >= BATCH_MAX_BYTES;
    const left = { items: isLarge ? ROW_MAX_PARTS : Number.POSITIVE_INFINITY };
    const read = row.map((cell, place) => readers[place]?.(cell, left) ?? cell);
    if (left.items >= 0) return read;
    for (const { place } of texts) textPlaces.add(place);
    return row;
  };
}
