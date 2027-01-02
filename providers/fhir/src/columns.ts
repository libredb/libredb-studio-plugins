/**
 * The columns of a result whose records may each have elements of their own: what is said of a record, its kind and its
 * id first, then the elements of the records read first in the order they are seen, and those a later part brings after
 * them. No column states a type, since an element may have one of several.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import { FhirError } from "./errors";
import { FIRST } from "./rows";

const MAX_COLUMNS = 1_000;
const TOO_MANY = "These records have more than 1,000 different elements. Name the ones to read in _elements.";

export interface Columns {
  /** Takes the elements of `rows` and answers the columns they bring. */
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
        if (known.size + brought.size > MAX_COLUMNS) throw new FhirError("byte-budget-refusal", TOO_MANY);
      }
      const ordered = [
        ...FIRST.filter((name) => brought.has(name)),
        ...[...brought].filter((name) => !FIRST.includes(name)),
      ];
      for (const name of ordered) known.add(name);
      return ordered.map((name) => ({ name }));
    },
    names: () => [...known],
  };
}
