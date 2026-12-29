/**
 * The columns of a result whose documents share no schema: the fields of the documents read first, in the order they
 * are seen, and those a later part brings after them. No column states a type, since an index has none.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import { MeilisearchError } from "./errors";

const MAX_COLUMNS = 1_000;
/** What the server says of a hit beside its fields. A field of such a name is shown under it too. */
const OF_A_HIT: ReadonlySet<string> = new Set([
  "_formatted",
  "_rankingScore",
  "_rankingScoreDetails",
  "_matchesPosition",
  "_geoDistance",
]);

export interface Columns {
  /** Takes the fields of `documents` and answers the columns they bring, what the server says of a hit last. */
  add(documents: readonly JsonObject[]): readonly Column[];
  /** The name of each column so far. */
  names(): readonly string[];
}

/** `narrowed` is the member of the request that names the fields to read. */
export function createColumns(narrowed: string): Columns {
  const known = new Set<string>();
  return {
    add(documents) {
      const brought = new Set<string>();
      for (const document of documents) {
        for (const name of Object.keys(document)) if (!known.has(name)) brought.add(name);
        if (known.size + brought.size > MAX_COLUMNS) {
          throw new MeilisearchError(
            "byte-budget-refusal",
            `These documents have more than 1,000 different fields. Name the ones to read in ${narrowed}.`,
          );
        }
      }
      const names = [...brought];
      const ordered = [...names.filter((name) => !OF_A_HIT.has(name)), ...names.filter((name) => OF_A_HIT.has(name))];
      for (const name of ordered) known.add(name);
      return ordered.map((name) => ({ name }));
    },
    names: () => [...known],
  };
}
