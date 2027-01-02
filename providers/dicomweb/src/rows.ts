/**
 * The row of a study, a series or an instance as cells under the columns of its result. Each element stands under its
 * own word, so that a rule of Studio's that masks a column by its name finds every value of it.
 */
import { BATCH_MAX_BYTES, type JsonCellText, staysText } from "@libredb/provider-sdk/calls";
import { isRawNumber, type JsonObject } from "./answer";
import { cellOf } from "./values";

const isNested = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !isRawNumber(value);

/** Whether the lists and objects of `row` are shown as their text, for the many items they have. */
function keepsText(row: JsonObject): boolean {
  return staysText(
    Object.values(row)
      .filter(isNested)
      .map((value) => JSON.stringify(value)),
  );
}

export interface RowsInput {
  readonly names: readonly string[];
  /** The number of the first of the rows in the result. */
  readonly firstRow: number;
  /** About what the rows take, below which none of them is looked at for its size. */
  readonly weight: number;
  /** Takes the texts of the cells whose numbers are shown as texts. */
  readonly texts: JsonCellText[];
  /** Takes the places of the columns in which a list or an object is shown as its text. */
  readonly textPlaces: Set<number>;
}

/** `rows` as the cells under the columns `names`. */
export function cellsOf(
  rows: readonly JsonObject[],
  { names, firstRow, weight, texts, textPlaces }: RowsInput,
): readonly (readonly unknown[])[] {
  return rows.map((row, at) => {
    const asText = weight >= BATCH_MAX_BYTES && keepsText(row);
    return names.map((name, column) => {
      if (!Object.hasOwn(row, name)) return undefined;
      const member = row[name];
      if (asText && isNested(member)) {
        textPlaces.add(column);
        return JSON.stringify(member);
      }
      const { value, text } = cellOf(member);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    });
  });
}
