/**
 * The columns of messages that share no fields: the time and the message, then the fields by name, and those a later
 * part brings after them. No column states a type, since a field may hold another one in each index.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { MessageRow } from "./cursor";
import { GraylogError } from "./errors";
import { isoMillis } from "./times";

/** The fields the first two columns show, each under its column's name. */
export const TIME_FIELD = "timestamp";
const LINE_FIELD = "message";

const FIXED: readonly Column[] = [{ name: "time" }, { name: "line" }];
const MAX_COLUMNS = 1_000;
const TOO_MANY = "These messages have more than 1,000 different fields. Narrow the query.";

/** The fields Graylog adds to a message, which stand last: its own by their mark, the streams and the id. */
function placeOf(field: string): number {
  if (field === "_id") return 3;
  if (field === "streams") return 2;
  return field.startsWith("gl2_") ? 1 : 0;
}

/** The order of two texts by code point, which the default sort's code units are not. */
export function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** `fields` in the order their columns stand in, without the two that have columns of their own. */
export function inColumnOrder(fields: Iterable<string>): readonly string[] {
  return [...fields]
    .filter((field) => field !== TIME_FIELD && field !== LINE_FIELD)
    .sort((a, b) => placeOf(a) - placeOf(b) || byCodePoint(a, b));
}

export interface Columns {
  /** The columns every result has. */
  readonly fixed: readonly Column[];
  /** Takes the fields of `rows`, and answers the columns they bring. */
  add(rows: readonly MessageRow[]): readonly Column[];
  /** The cells of `row` under the columns so far, undefined for a field it does not have. */
  cells(row: MessageRow): readonly unknown[];
}

export function createColumns(): Columns {
  /** The place of each field's cell. */
  const places = new Map<string, number>([
    [TIME_FIELD, 0],
    [LINE_FIELD, 1],
  ]);
  const names = new Set(FIXED.map(({ name }) => name));
  const named = (wanted: string): Column => {
    let name = wanted;
    for (let repeat = 2; names.has(name); repeat += 1) name = `${wanted} (${repeat})`;
    names.add(name);
    return { name };
  };
  return {
    fixed: FIXED,
    add(rows) {
      const unknown = new Set<string>();
      for (const { fields } of rows) for (const field of fields.keys()) if (!places.has(field)) unknown.add(field);
      if (names.size + unknown.size > MAX_COLUMNS) throw new GraylogError("byte-budget-refusal", TOO_MANY);
      return inColumnOrder(unknown).map((field) => {
        places.set(field, names.size);
        return named(field);
      });
    },
    cells(row) {
      const cells: unknown[] = Array(names.size).fill(undefined);
      for (const [field, value] of row.fields) cells[places.get(field) as number] = value;
      cells[0] = isoMillis(row.ms);
      return cells;
    },
  };
}
