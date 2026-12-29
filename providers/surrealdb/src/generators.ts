/**
 * The requests Studio writes for a table of the tree, and the package's function table. Each names the table's own
 * place in a USE, so it reads the same table whatever the connection names, and holds a LIMIT.
 */
import { surrealqlConfirmation } from "./confirmation";
import { quotedName } from "./names";

/** The records a click on a table asks for. */
const RECORDS = 50;

export function surrealqlTable(path: readonly string[]): string {
  const [namespace, database, name] = path as readonly [string, string, string];
  return `USE NS ${quotedName(namespace)} DB ${quotedName(database)};\nSELECT * FROM ${quotedName(name)} LIMIT ${RECORDS};`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const SURREALDB_FUNCTIONS = Object.freeze({
  surrealdb: Object.freeze({ surrealqlTable, surrealqlSelect: surrealqlTable, surrealqlConfirmation }),
});
