/**
 * A handle whose caller is denied file access (`policy.allowExternalFileAccess` false): it reads and writes its own
 * database, and no statement reaches another file.
 *
 * SQLite asks the handle's authorizer while it compiles a statement, so the rule reads what the engine parsed and never
 * the statement's text. Every way a statement names another database file is `SQLITE_ATTACH`: ATTACH itself, with the
 * file as SQLite read it, or null where it is an expression or a bound value, and VACUUM INTO, which attaches the file it
 * writes. A plain VACUUM attaches the empty name, SQLite's own temporary database, and `:memory:` names no file, so those
 * two are allowed exactly as written; every other name is refused, a `file:` URI of an in-memory database included. The
 * two PRAGMAs that name a directory for SQLite's own files are refused too. `load_extension` is off in every node:sqlite
 * handle. Measured on Node 24.22.1, 24.24.0 and 26.15.0 and on Bun 1.5.0 (2026-12-26), which answer alike.
 *
 * The child process cannot import this module (it runs from `node -e`), so its bootstrap carries
 * `CHILD_AUTHORIZE_CONFINED`, the rule in plain JavaScript; tests/unit/confine.test.ts holds the two to one answer for
 * every action SQLite asks about, and tests/integration/file-access.test.ts runs both.
 */

/** Answers SQLite's authorizer: 0 allows the action, 1 (`SQLITE_DENY`) refuses the statement. */
export function authorizeConfined(action: number, first: string | null): number {
  // SQLITE_ATTACH, whose first argument is the file.
  if (action === 24) return first === "" || first === ":memory:" ? 0 : 1;
  // SQLITE_PRAGMA, whose first argument is the PRAGMA's name.
  if (action === 19) return /^(?:temp|data)_store_directory$/i.test(first ?? "") ? 1 : 0;
  return 0;
}

/** `authorizeConfined` as the child's program carries it (./worker.ts). */
export const CHILD_AUTHORIZE_CONFINED = [
  "function authorizeConfined(action, first) {",
  '  if (action === 24) return first === "" || first === ":memory:" ? 0 : 1;',
  '  if (action === 19) return /^(?:temp|data)_store_directory$/i.test(first || "") ? 1 : 0;',
  "  return 0;",
  "}",
].join("\n");

/** The refusal of an open that must be confined on a runtime that cannot confine it. */
export const SQLITE_CANNOT_CONFINE =
  "This connection may reach no file but its own database, and this runtime's node:sqlite cannot hold a statement to that: run Studio on Node.js 24.10 or later";

/** The words SQLite refuses an unauthorized statement in: at its compilation, and inside VACUUM INTO. */
const UNAUTHORIZED = /^(?:not authorized|authorization denied)$/;

/** The sentence a confined handle's refused statement is answered with, or null for any other failure. */
export function confinedRefusal(message: string): string | null {
  return UNAUTHORIZED.test(message)
    ? `This connection may reach no file but its own database, so a statement that names another file, such as ATTACH or VACUUM INTO, is refused; an administrator reaches other files where the server sets LIBREDB_ADMIN_FILE_ACCESS=full: ${message}`
    : null;
}
