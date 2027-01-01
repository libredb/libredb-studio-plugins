/**
 * The columns of a result whose documents may each have fields of their own: the id first, then the fields of the
 * documents read first in the order they are seen, and those a later part brings after them. What the server says of a
 * hit stands last. No column states a type, since a document may hold fields its collection does not name.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import { TypesenseError } from "./errors";
import { OF_A_HIT } from "./rows";

const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "These documents have more than 1,000 different fields. Name the ones to read in include_fields, or leave some out with exclude_fields.";

export interface Columns {
  /** Takes the fields of `rows` and answers the columns they bring. */
  add(rows: readonly JsonObject[]): readonly Column[];
  /** The name of each column so far. */
  names(): readonly string[];
}

export function createColumns(): Columns {
  const known = new Set<string>();
  return {
    add(rows) {
      const brought = new Set<string>();
      for (const row of rows) {
        for (const name of Object.keys(row)) if (!known.has(name)) brought.add(name);
        if (known.size + brought.size > MAX_COLUMNS) throw new TypesenseError("byte-budget-refusal", TOO_MANY);
      }
      const names = [...brought];
      const ordered = [
        ...names.filter((name) => name === "id"),
        ...names.filter((name) => name !== "id" && !OF_A_HIT.includes(name)),
        ...OF_A_HIT.filter((name) => brought.has(name)),
      ];
      for (const name of ordered) known.add(name);
      return ordered.map((name) => ({ name }));
    },
    names: () => [...known],
  };
}
