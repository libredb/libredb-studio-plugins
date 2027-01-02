/**
 * The row of a record: its elements under their own names, so that a rule of Studio's that masks a column by its name
 * finds every value of it. What the package says of a record stands under names no element has.
 */
import { BATCH_MAX_BYTES, type JsonCellText, staysText } from "@libredb/provider-sdk/calls";
import { isRawNumber, type JsonObject, memberOf, textOf } from "./answer";
import { shortForm } from "./short-forms";
import { cellOf, elementsOf, narrativeShown } from "./values";

/** The columns that stand first, in this order, where a result has them. */
export const FIRST: readonly string[] = ["_searchMode", "versionId", "lastUpdated", "change", "resourceType", "id"];

/** A record a search found. `isIncluded` where it was asked for beside the matches. */
export function foundRow(record: JsonObject, isIncluded: boolean): JsonObject {
  const shown = Object.entries(elementsOf(record)).map(([name, element]) => {
    const text = (name === "text" ? narrativeShown(element) : undefined) ?? shortForm(element);
    return [name, text ?? element] as const;
  });
  return Object.fromEntries(isIncluded ? [["_searchMode", "include"], ...shown] : shown);
}

/** A version number out of an entity tag. */
const numberIn = (etag: string | undefined): string | undefined => /^(?:W\/)?"(.+)"$/.exec(etag ?? "")?.[1];

/** What made a version, or undefined where its entry does not say: some servers name a read there. */
function changeOf(entry: unknown): string | undefined {
  const method = textOf(memberOf(entry, "request"), "method") ?? "";
  if (method === "DELETE") return "deleted";
  const isNew = textOf(memberOf(entry, "response"), "status")?.startsWith("201") === true;
  if (method === "POST" || isNew) return "created";
  return method === "PUT" || method === "PATCH" ? "changed" : undefined;
}

/** An entry of a history: the version and what happened, then the record as it was, which a deleted one has none of. */
export function versionRow(entry: unknown, record: JsonObject | undefined): JsonObject {
  const [meta, response] = [memberOf(record, "meta"), memberOf(entry, "response")];
  const about = {
    versionId: textOf(meta, "versionId") ?? numberIn(textOf(response, "etag")),
    lastUpdated: textOf(meta, "lastUpdated") ?? textOf(response, "lastModified"),
    change: changeOf(entry),
  };
  const stated = Object.entries(about).filter(([, value]) => value !== undefined);
  return Object.fromEntries([...stated, ...Object.entries(record === undefined ? {} : elementsOf(record))]);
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
