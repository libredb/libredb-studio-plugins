/**
 * The columns of a result whose rows may each have elements of their own: the UIDs of the levels first, then the
 * elements of the rows read first in the order they are seen, and those a later part brings after them. No column states
 * a type, since a cell may hold one value or a list.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import { DicomwebError } from "./errors";

/** What a request for the next level is written with. */
const FIRST: readonly string[] = ["StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"];

const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "These rows have more than 1,000 different elements. Search the instances, with the elements you need in includefield.";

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
        if (known.size + brought.size > MAX_COLUMNS) throw new DicomwebError("byte-budget-refusal", TOO_MANY);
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
