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
const NAME_THEM = "Name the ones to read in fields.";
const TOO_MANY = `These documents have more than 1,000 different fields. ${NAME_THEM}`;
const TOO_LONG = `These documents have a field whose name is longer than 1,000 characters. ${NAME_THEM}`;

export interface Columns {
  /** Takes the members of `rows` and answers the columns they bring. */
  add(rows: readonly JsonObject[]): readonly Column[];
  /** The member each column so far shows. */
  names(): readonly string[];
}

export function createColumns(): Columns {
  const known = new Set<string>();
  const given = new Set<string>();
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
        for (const name of Object.keys(row)) {
          if (known.has(name)) continue;
          if (known.size === MAX_COLUMNS) throw new CouchdbError("byte-budget-refusal", TOO_MANY);
          if (name.length > MAX_NAME) throw new CouchdbError("byte-budget-refusal", TOO_LONG);
          known.add(name);
          brought.push(named(name));
        }
      }
      return brought;
    },
    names: () => [...known],
  };
}
