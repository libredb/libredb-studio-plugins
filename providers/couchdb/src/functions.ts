/**
 * The requests Studio writes for an object of the tree, and the package's function table. No request has a limit: the
 * grid's page bounds a read, and Load more goes on from there.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { couchdbConfirmation } from "./confirmation";
import { namesOf } from "./objects";
import { shownSentence } from "./shown";

const MAX_FIELDS = 20;
/** A name `fields` takes for the member itself: a dot in one would ask for a member inside another. */
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `name` in JSON's quotes, with each character that would be drawn as nothing or move the text written as its escape. */
const quoted = (name: string): string => shownSentence(JSON.stringify(name));

export function couchdbTable(path: readonly string[]): string {
  const [db = "", segment = ""] = path;
  const { design, view } = namesOf(segment);
  if (view === undefined) return `{"find": {"db": ${quoted(db)}, "selector": {}}}`;
  return `{"view": {"db": ${quoted(db)}, "design": ${quoted(design)}, "view": ${quoted(view)}, "reduce": false}}`;
}

export function couchdbSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const [db = "", segment = ""] = path;
  const names = columns.map(({ name }) => name).filter((name) => PLAIN_NAME.test(name));
  if (names.length === 0 || namesOf(segment).view !== undefined) return couchdbTable(path);
  return `{
  "find": {
    "db": ${quoted(db)},
    "selector": {},
    "fields": [${names.slice(0, MAX_FIELDS).map(quoted).join(", ")}]
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const COUCHDB_FUNCTIONS = Object.freeze({
  couchdb: Object.freeze({ couchdbTable, couchdbSelect, couchdbConfirmation }),
});
