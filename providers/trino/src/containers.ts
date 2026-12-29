/**
 * Arrays, maps and rows of a server that sends each of them as a text that holds JSON, and one inside another as a text
 * in that text (measured on Presto 0.300 and 0.287). Read by the type the column declares, they are the values another
 * server sends as JSON: a list for an array and for a row, an object for a map.
 */
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";

/** How deep a cell is read. Each level of text doubles the escapes below it, so no answer comes near it. */
const MAX_LEVELS = 32;

/** The value of one cell, read from what the server sent for it. */
export type CellReader = (cell: unknown) => unknown;

/** The JSON `text` holds, or undefined where it holds none. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(quoteUnsafeIntegers(text)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The reader of the cells of a column of the type `signature` describes, or null for a type that holds no container,
 * whose cells are left as they came.
 *
 * Only what the type declares a container is parsed, so `[1, 2]` in an array of texts stays that text. A cell that does
 * not hold what its type says stays as it came too: one odd value fails no answer.
 */
export function containerReader(signature: unknown, level = 0): CellReader | null {
  if (typeof signature !== "object" || signature === null || level >= MAX_LEVELS) return null;
  const { rawType, typeArguments } = signature as { rawType?: unknown; typeArguments?: unknown };
  if (rawType !== "array" && rawType !== "map" && rawType !== "row") return null;

  const readers = Array.isArray(typeArguments)
    ? typeArguments.map((argument) => containerReader(argument, level + 1))
    : [];
  const read = (value: unknown, argument: number): unknown => readers[argument]?.(value) ?? value;
  return (cell) => {
    const held = typeof cell === "string" ? parsed(cell) : cell;
    if (rawType === "map") {
      if (typeof held !== "object" || held === null || Array.isArray(held)) return cell;
      return Object.fromEntries(Object.entries(held).map(([key, value]) => [key, read(value, 1)]));
    }
    if (!Array.isArray(held)) return cell;
    return held.map((value, at) => read(value, rawType === "row" ? at : 0));
  };
}
