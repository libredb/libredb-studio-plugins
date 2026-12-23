/**
 * The values of columns as the agent's own statement lists them (`columnValuesCompose`), read through a read-only
 * session of a role that may not read everything, for the live checks of both servers.
 */
import { columnValuesBuild, columnValuesCompose } from "../../src/overlay";
import type { PostgresSession } from "../../src/session";

/**
 * The statements that make the tables, analyse them and let `reader` read them but for one column: columns of few and
 * of many values, one of names that each stand on one row, and a table whose row security holds for `reader`.
 */
export function listedTables(reader: string): string {
  return (
    " CREATE TABLE listed (id INT PRIMARY KEY, status TEXT, city VARCHAR(20), note TEXT, withheld TEXT);" +
    " INSERT INTO listed SELECT i, (ARRAY['new', 'paid', 'sent'])[1 + i % 3]," +
    " (ARRAY['Ankara', 'İstanbul'])[1 + i % 2], 'note ' || i::TEXT, 'x' FROM generate_series(1, 300) AS g(i);" +
    " CREATE TABLE people (name TEXT); INSERT INTO people VALUES ('Ada'), ('Ben'), ('Cem');" +
    " CREATE TABLE guarded (owner TEXT); INSERT INTO guarded SELECT 'x' FROM generate_series(1, 300);" +
    " ALTER TABLE guarded ENABLE ROW LEVEL SECURITY;" +
    ` GRANT SELECT (id, status, city, note) ON listed TO ${reader}; GRANT SELECT ON people, guarded TO ${reader};` +
    " ANALYZE listed; ANALYZE people; ANALYZE guarded;"
  );
}

/** What the statement lists of those tables. */
export const LISTED: readonly string[] = [
  "public.listed.city: Ankara, İstanbul",
  "public.listed.status: new, paid, sent",
];

/** Reads the values as the agent does, and throws where they are others than `expected`. */
export async function checkListedValues(
  session: PostgresSession,
  budget: Parameters<PostgresSession["queryReadOnly"]>[1],
  expected: readonly string[],
): Promise<void> {
  const { rows } = await session.queryReadOnly(columnValuesCompose(20), budget);
  const values = columnValuesBuild(rows as Record<string, unknown>[], 20);
  const seen = [...values].flatMap(([table, columns]) =>
    [...columns].map(([column, list]) => `${table}.${column}: ${list.toSorted().join(", ")}`),
  );
  if (seen.join("\n") !== expected.join("\n")) throw new Error(`the values statement lists ${JSON.stringify(seen)}`);
  console.log(`ok   the agent's values statement lists ${expected.length} columns`);
}
