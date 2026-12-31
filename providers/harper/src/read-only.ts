/**
 * The two locks of a read-only connection, which every statement of the editor passes. The gate here lets pass a
 * SELECT and nothing else. For a super user the server holds the second: it is told to run the statement as a role
 * that may do nothing but read the tables the statement names. Only a super user may ask for that, so for everyone else
 * the second lock is the user's own role.
 */
import { refusedBeforeSend } from "./errors";
import type { Table, Verdict } from "./gate";

interface TableRights {
  readonly read: true;
  readonly insert: false;
  readonly update: false;
  readonly delete: false;
  readonly attribute_permissions: readonly [];
}

/** The permission of a role that may run SQL and read the tables it names. */
export type ReadRole = Readonly<Record<string, unknown>>;

const ONLY_READS: TableRights = Object.freeze({
  read: true,
  insert: false,
  update: false,
  delete: false,
  attribute_permissions: [] as const,
});

/** The members of a permission that stand for a right and not for a database. */
const RIGHTS: ReadonlySet<string> = new Set(["super_user", "cluster_user", "structure_user", "operations"]);

const WITHOUT_DATABASE = "On a read-only connection write the table as database.table.";
const OF_SYSTEM = "The database system holds Harper's users and roles, and a read-only connection does not read it.";
const NAMED_AS_RIGHT =
  "A database of this name cannot be read on a read-only connection: Harper would take the name for a right.";

/** @throws The refusal of a statement that is no read, on a connection that may only read. */
export function refuseWrite({ readOnly, verdict }: { readonly readOnly: boolean; readonly verdict: Verdict }): void {
  if (!readOnly || verdict.kind === "select") return;
  throw refusedBeforeSend(
    `${verdict.kind.toUpperCase()} is a write, and this connection is read-only: turn off Read-only in its settings to run it.`,
  );
}

/**
 * The role a statement that reads `tables` is run as. An object without a prototype, so a database or a table named
 * like a member every object has is one of its own.
 */
export function readRole(tables: readonly Table[]): ReadRole {
  const databases = new Map<string, Record<string, TableRights>>();
  for (const { database, table } of tables) {
    if (database === undefined) throw refusedBeforeSend(WITHOUT_DATABASE);
    if (database.toLowerCase() === "system") throw refusedBeforeSend(OF_SYSTEM);
    if (RIGHTS.has(database.toLowerCase())) throw refusedBeforeSend(NAMED_AS_RIGHT);
    const known = databases.get(database) ?? (Object.create(null) as Record<string, TableRights>);
    known[table] = ONLY_READS;
    databases.set(database, known);
  }
  const role = Object.create(null) as Record<string, unknown>;
  role.super_user = false;
  role.operations = ["sql"];
  for (const [database, known] of databases) role[database] = { tables: known };
  return role;
}
