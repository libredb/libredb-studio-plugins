/**
 * The columns of a result whose documents share no schema: the members of the rows read first, in the order they are
 * seen, and those a later part brings after them. No column states a type, since a member may hold another one in the
 * next document.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { UNNAMED_FIELD } from "@libredb/provider-sdk/rows";
import type { JsonObject } from "./answer";
import { CouchdbError } from "./errors";

/** The most columns of a result, and of a described database. */
export const MAX_COLUMNS = 1_000;
const MAX_NAME = 1_000;
const TOO_MANY = "These documents have more than 1,000 different fields. Name the ones to read in fields.";

/** Whether the field `name` has a column: a longer one is left out, so that it does not fail the rest of the read. */
export const hasColumn = (name: string): boolean => name.length <= MAX_NAME;

export interface Columns {
  /** Takes the members of `rows` and answers the columns they bring. */
  add(rows: readonly JsonObject[]): readonly Column[];
  /** The member each column so far shows. */
  names(): readonly string[];
  /** How many fields the first document with a name too long for a column has of them, 0 where none has one. */
  leftOut(): number;
}

export function createColumns(): Columns {
  const known = new Set<string>();
  const given = new Set<string>();
  let leftOut = 0;
  /** A document may have a field with an empty name, which no column can have, and one named as that is shown. */
  const named = (field: string): Column => {
    const wanted = field === "" ? UNNAMED_FIELD : field;
    let name = wanted;
    for (let repeat = 2; given.has(name); repeat += 1) name = `${wanted} (${repeat})`;
    given.add(name);
    return { name };
  };
  return {
    add(rows) {
      const brought: Column[] = [];
      for (const row of rows) {
        const all = Object.keys(row);
        const names = all.filter(hasColumn);
        if (leftOut === 0) leftOut = all.length - names.length;
        for (const name of names) {
          if (known.has(name)) continue;
          if (known.size === MAX_COLUMNS) throw new CouchdbError("byte-budget-refusal", TOO_MANY);
          known.add(name);
          brought.push(named(name));
        }
      }
      return brought;
    },
    names: () => [...known],
    leftOut: () => leftOut,
  };
}
