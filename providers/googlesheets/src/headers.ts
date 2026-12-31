/**
 * The names of columns: the texts of the header row, and a column's letters where the header says nothing. A column
 * behind the last header is shown only where a value stands in it, so the unused columns of a grid do not appear.
 */
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { lettersOf } from "./a1";
import type { JsonObject } from "./client";
import { faultOf, valueOf } from "./values";

/** The text a header cell gives its column, or undefined where it gives none. */
export type HeaderText = string | undefined;

const MAX_NAME = 200;
/** A text that draws nothing. */
const BLANK = /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

function headerText(cell: JsonObject | undefined): HeaderText {
  if (faultOf(cell) !== undefined) return undefined;
  const text = String(valueOf(cell) ?? "");
  return BLANK.test(text) ? undefined : text.slice(0, MAX_NAME).toWellFormed();
}

/** The texts of `width` header cells. */
export const headerTexts = (cells: readonly JsonObject[], width: number): readonly HeaderText[] =>
  Array.from({ length: width }, (_, at) => headerText(cells[at]));

/** The names of the columns that begin at `left`, one for each text, no two alike. */
export const columnNames = (texts: readonly HeaderText[], left: number): readonly string[] =>
  uniqueFieldNames(texts.map((text, at) => text ?? lettersOf(left + at)));

/** How many columns are shown whatever stands in them: all up to the last one with a header. */
export const headedColumns = (texts: readonly HeaderText[]): number =>
  texts.findLastIndex((text) => text !== undefined) + 1;
