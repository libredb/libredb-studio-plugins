/**
 * The text of a list of rows, changed before it is parsed: where a number has to keep the digits it was written with,
 * and where a document is nested deeper than a cell can hold. Every other cell stays what it is.
 */
import { MAX_VALUE_DEPTH } from "@libredb/provider-sdk/values";

/** How deep a list of rows may be with every cell a value: the host's codec counts the batch around the list too. */
export const ROWS_DEPTH = MAX_VALUE_DEPTH - 1;

/** `rows`, the JSON of a list of rows, with each document too deep as a text; its place in the row goes to `places`. */
export function withDeepAsText(rows: string, places: Set<number>): string {
  const kept: string[] = [];
  let [depth, deepest, begun, place, read] = [0, 0, 0, 0, 0];
  let isText = false;
  for (let at = 0; at < rows.length; at += 1) {
    const sign = rows[at] as string;
    if (isText) {
      if (sign === "\\") at += 1;
      else if (sign === '"') isText = false;
    } else if (sign === '"') isText = true;
    else if (sign === "," && depth === 2) place += 1;
    else if (sign === "[" || sign === "{") {
      if (depth === 1) place = 0;
      if (depth === 2) [begun, deepest] = [at, 0];
      depth += 1;
      deepest = Math.max(deepest, depth);
    } else if (sign === "]" || sign === "}") {
      depth -= 1;
      if (depth !== 2 || deepest <= ROWS_DEPTH) continue;
      kept.push(rows.slice(read, begun), JSON.stringify(rows.slice(begun, at + 1)));
      read = at + 1;
      places.add(place);
    }
  }
  return kept.join("") + rows.slice(read);
}

/** A string, a number, or a sign that says where a cell stands. */
const PIECE = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*|[[\]{},]/g;

/** `rows` with each number in the cells at `places` as a text, since a `numeric` keeps the zeros at its end. */
export function withDigitsAsText(rows: string, places: ReadonlySet<number>): string {
  let [depth, place] = [0, 0];
  return rows.replace(PIECE, (piece) => {
    if (piece === "[" || piece === "{") {
      if (depth === 1) place = 0;
      depth += 1;
    } else if (piece === "]" || piece === "}") depth -= 1;
    else if (piece === ",") place += depth === 2 ? 1 : 0;
    else if (piece[0] !== '"' && places.has(place)) return `"${piece}"`;
    return piece;
  });
}
