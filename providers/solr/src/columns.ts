/**
 * The columns of a result whose documents share no schema: the fields of the documents read first, in the order they
 * are seen, and those a later part brings after them. No column states a type, since only the schema knows it.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import { SolrError } from "./errors";

/** The column that shows what was highlighted, which is no field of a document. */
export const HIGHLIGHTING = Symbol("highlighting");
const HIGHLIGHTING_NAME = "[highlighting]";

const MAX_COLUMNS = 1_000;
const TOO_MANY = "These documents have more than 1,000 different fields. Name the ones to read in fields.";

export interface Columns {
  /** Takes the fields of `docs`, and the highlighting where there is one, and answers the columns they bring. */
  add(docs: readonly JsonObject[], highlighted: boolean): readonly Column[];
  /** What each column so far shows: a field by its name, or the highlighting. */
  shown(): readonly (string | typeof HIGHLIGHTING)[];
}

export function createColumns(): Columns {
  const known = new Set<string | typeof HIGHLIGHTING>();
  const names = new Set<string>();
  /** Two columns alone can want one name: the highlighting, and a field that is called the same. */
  const named = (wanted: string): Column => {
    let name = wanted;
    for (let repeat = 2; names.has(name); repeat += 1) name = `${wanted} (${repeat})`;
    names.add(name);
    return { name };
  };
  return {
    add(docs, highlighted) {
      const brought: Column[] = [];
      const take = (shown: string | typeof HIGHLIGHTING): void => {
        if (known.has(shown)) return;
        if (known.size === MAX_COLUMNS) throw new SolrError("byte-budget-refusal", TOO_MANY);
        known.add(shown);
        brought.push(named(shown === HIGHLIGHTING ? HIGHLIGHTING_NAME : shown));
      };
      for (const doc of docs) for (const field of Object.keys(doc)) take(field);
      if (highlighted) take(HIGHLIGHTING);
      return brought;
    },
    shown: () => [...known],
  };
}
