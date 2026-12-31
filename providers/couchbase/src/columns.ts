/**
 * The columns of a result whose documents need not share their fields, for rows that are read a part at a time: the names
 * of the statement's signature, or, where it is a wildcard, the fields of the rows read first, in the order they are
 * seen, and those that later rows bring after them.
 */
import { ANSWER_LIST_MAX, type Column } from "@libredb/provider-sdk/calls";
import { UNNAMED_FIELD } from "@libredb/provider-sdk/rows";
import { CouchbaseBudgetRefusal } from "./errors";
import type { CouchbaseRow } from "./transport";

/** The most characters the names of a wildcard's columns take together, since they are held to the end of the result. */
const MAX_NAMES_LENGTH = 4_194_304;

const TOO_MANY_FIELDS = `The rows of the result have too many different fields to be shown as columns: more than ${ANSWER_LIST_MAX.columns.toLocaleString("en-US")}, or names of more than ${MAX_NAMES_LENGTH.toLocaleString("en-US")} characters together. Name the fields to read in the SELECT list.`;

export interface Columns {
  /** The columns the signature names, none where it is a wildcard. */
  readonly first: readonly Column[];
  /** Takes the fields of `rows` and answers the columns they bring, none where the signature names them all. */
  add(rows: readonly CouchbaseRow[]): readonly Column[];
  /** `row` as the columns so far show it, a field it lacks as undefined. */
  cells(row: CouchbaseRow): unknown[];
  /** How many columns there are so far. */
  readonly size: number;
}

/** The columns of the names `declared`, or of the rows' own fields where it is null. */
export function createColumns(declared: readonly string[] | null): Columns {
  /** The field each column shows, and the names the columns have. */
  const fields = new Set<string>();
  const given = new Set<string>();
  let length = 0;

  /** The columns of `fresh`, which have none yet. A field with an empty name is shown under one no field has. */
  const named = (fresh: readonly string[]): Column[] => {
    for (const field of fresh) fields.add(field);
    return fresh.map((field) => {
      const wanted = field === "" ? UNNAMED_FIELD : field;
      let name = wanted;
      for (let repeat = 2; given.has(name) || (name !== field && fields.has(name)); repeat += 1) {
        name = `${wanted} (${repeat})`;
      }
      given.add(name);
      return { name };
    });
  };

  const first = named(declared ?? []);
  return {
    first,
    add(rows) {
      if (declared !== null) return [];
      const fresh = new Set<string>();
      for (const row of rows) {
        for (const field of Object.keys(row)) {
          if (fields.has(field) || fresh.has(field)) continue;
          length += field.length;
          if (fields.size + fresh.size === ANSWER_LIST_MAX.columns || length > MAX_NAMES_LENGTH) {
            throw new CouchbaseBudgetRefusal(TOO_MANY_FIELDS, "byte-budget-refusal");
          }
          fresh.add(field);
        }
      }
      return named([...fresh]);
    },
    cells: (row) => Array.from(fields, (field) => (Object.hasOwn(row, field) ? row[field] : undefined)),
    get size() {
      return fields.size;
    },
  };
}
