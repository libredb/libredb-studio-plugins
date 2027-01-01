/**
 * The row of a hit: its document, and beside its fields what the server says of the hit, each only where it says
 * something. A field of the document that has such a name is the document's, and the figure is left out.
 */
import { BATCH_MAX_BYTES, type JsonCellText, staysText } from "@libredb/provider-sdk/calls";
import { figureOf, isObject, isRawNumber, type JsonObject } from "./answer";
import type { Hit } from "./search";
import { cellOf } from "./values";

/** The columns of what the server says of a hit, which stand behind the fields of the documents. */
export const OF_A_HIT: readonly string[] = [
  "_highlight",
  "_text_match",
  "_vector_distance",
  "_geo_distance_meters",
  "_curated",
];

/** What the server writes as the distance of a document without the point that is sorted by. */
const NO_DISTANCE = 2_147_483_647;

const filled = (value: JsonObject): JsonObject | undefined => (Object.keys(value).length > 0 ? value : undefined);

/** The distances of `value` by their fields, without those that are none. */
function distances(value: unknown): JsonObject | undefined {
  if (!isObject(value)) return undefined;
  return filled(Object.fromEntries(Object.entries(value).filter(([, meters]) => figureOf(meters) !== NO_DISTANCE)));
}

/** `hit` as a row. The match of a text is a figure only where the search is for one. */
export function rowOf({ document, curated, said }: Hit, q: string): JsonObject {
  const { highlight, text_match, vector_distance, geo_distance_meters } = said;
  const figures: readonly (readonly [string, unknown])[] = [
    ["_highlight", isObject(highlight) ? filled(highlight) : undefined],
    ["_text_match", q === "*" ? undefined : text_match],
    ["_vector_distance", vector_distance],
    ["_geo_distance_meters", distances(geo_distance_meters)],
    ["_curated", curated ? true : undefined],
  ];
  const stated = figures.filter(([, value]) => value !== undefined);
  return stated.length === 0 ? document : { ...Object.fromEntries(stated), ...document };
}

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
