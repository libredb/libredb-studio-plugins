/**
 * The columns of a result and its rows. Records come without a list of columns, so a column stands where its field
 * came first, under the name Salesforce gives it, and a later record may add one. SOQL reads names without case, so a
 * field is one column however the statement and an answer spell it.
 */
import { staysText } from "@libredb/provider-sdk/calls";
import { scalarOf, valueOf } from "./json-text";
import { asSalesforce, documentOf, type Field, fieldsOf, MAX_COLUMNS, TOO_MANY_COLUMNS } from "./records";

export interface Columns {
  names(): readonly string[];
  /** Adds the column of `path`, for a result without records. */
  addPath(path: string): void;
  /** Adds the columns of `record` that none before it had. */
  add(record: string): void;
  /** The row `record` is, with an undefined cell for a field it lacks. */
  rowOf(record: string): readonly unknown[];
  /** The places of the columns in which a row so far has a document or a list as its text. */
  readonly textPlaces: ReadonlySet<number>;
}

const NULL: Pick<Field, "text" | "kind"> = { text: "null", kind: "scalar" };

/** The columns of a statement whose list of fields names `paths`. */
export function createColumns(paths: readonly string[]): Columns {
  const names: string[] = [];
  const places = new Map<string, number>();
  const textPlaces = new Set<number>();

  /** The place of `path`, the `nth` field of that name in its record. */
  const placeOf = (path: string, nth: number): number => {
    const name = nth === 1 ? path : `${path} (${nth})`;
    const known = places.get(name.toLowerCase());
    if (known !== undefined) return known;
    if (names.length === MAX_COLUMNS) throw TOO_MANY_COLUMNS;
    names.push(name);
    places.set(name.toLowerCase(), names.length - 1);
    return names.length - 1;
  };

  /** The fields of `record` at their places. A parent that is null has the fields the statement asked of it. */
  const placed = (record: string): readonly (readonly [place: number, field: Pick<Field, "text" | "kind">])[] => {
    const seen = new Map<string, number>();
    const at = (path: string): number => {
      const nth = (seen.get(path.toLowerCase()) ?? 0) + 1;
      seen.set(path.toLowerCase(), nth);
      return placeOf(path, nth);
    };
    return fieldsOf(record).flatMap((field) => {
      const inside = `${field.path.toLowerCase()}.`;
      const below = field.text === "null" ? paths.filter((path) => path.toLowerCase().startsWith(inside)) : [];
      return below.length === 0 ? [[at(field.path), field] as const] : below.map((path) => [at(path), NULL] as const);
    });
  };

  return {
    names: () => names,
    addPath(path) {
      placeOf(path, 1);
    },
    add(record) {
      placed(record);
    },
    rowOf(record) {
      const fields = placed(record);
      const nested = fields.filter(([, { kind }]) => kind !== "scalar");
      const asText = staysText(nested.map(([, { text }]) => text));
      if (asText) for (const [place] of nested) textPlaces.add(place);
      const row: unknown[] = Array.from({ length: names.length });
      for (const [place, { kind, text }] of fields) {
        if (kind === "scalar") row[place] = asSalesforce(() => scalarOf(text));
        else row[place] = asText ? text : asSalesforce(() => valueOf(text, documentOf));
      }
      return row;
    },
    textPlaces,
  };
}
