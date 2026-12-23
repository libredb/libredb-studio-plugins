/**
 * The values of columns as the agent's own statement lists them (`columnValuesCompose`), read through a read-only
 * session of a role that may not read everything, for the live checks of both servers.
 */
import { columnValuesBuild, columnValuesCompose } from "../../src/overlay";
import type { PostgresSession } from "../../src/session";

/**
 * The statements that make the tables, analyse them and let `reader` read them. Each column and table but those of
 * `LISTED` is there for one rule that leaves it out, which its comment names.
 */
export function listedTables(reader: string): string {
  const columns: readonly (readonly [name: string, type: string, value: string])[] = [
    ["status", "TEXT", "(ARRAY['new', 'paid', 'sent'])[1 + i % 3]"],
    ["city", "VARCHAR(20)", "(ARRAY['Ankara', 'İstanbul'])[1 + i % 2]"],
    // No text.
    ["stars", "INT", "i % 3"],
    // Every value stands on one row.
    ["note", "TEXT", "'note ' || i::TEXT"],
    // One of its three values stands on one row, so the statistics hold two.
    ["rare", "TEXT", "CASE WHEN i = 1 THEN 'once' ELSE (ARRAY['a', 'b'])[1 + i % 2] END"],
    // More than 20 different values.
    ["many", "TEXT", "'kind ' || (i % 30)::TEXT"],
    // The number of its values is stated by hand, and is wrong.
    ["stated", "TEXT", "CASE WHEN i % 10 = 0 THEN 'own ' || i::TEXT ELSE (ARRAY['a', 'b', 'c'])[1 + i % 3] END"],
    // Not granted to `reader`.
    ["withheld", "TEXT", "'x'"],
  ];
  return (
    ` CREATE TABLE listed (${columns.map(([name, type]) => `${name} ${type}`).join(", ")});` +
    " ALTER TABLE listed ALTER COLUMN stated SET (n_distinct = 3);" +
    ` INSERT INTO listed SELECT ${columns.map(([, , value]) => value).join(", ")} FROM generate_series(1, 300) AS g(i);` +
    ` GRANT SELECT (status, city, stars, note, rare, many, stated) ON listed TO ${reader};` +
    // Its row security holds for `reader`.
    " CREATE TABLE guarded (owner TEXT); INSERT INTO guarded SELECT 'x' FROM generate_series(1, 300);" +
    " ALTER TABLE guarded ENABLE ROW LEVEL SECURITY;" +
    // Granted to `reader`, in a schema that `reader` may not use.
    " CREATE SCHEMA closed; CREATE TABLE closed.cases (diagnosis TEXT);" +
    " INSERT INTO closed.cases SELECT 'x' FROM generate_series(1, 300);" +
    // Each partition holds one of the two values.
    " CREATE TABLE parted (id INT, kind TEXT) PARTITION BY RANGE (id);" +
    " CREATE TABLE parted_low PARTITION OF parted FOR VALUES FROM (0) TO (150);" +
    " CREATE TABLE parted_high PARTITION OF parted FOR VALUES FROM (150) TO (300);" +
    " INSERT INTO parted SELECT i, (ARRAY['low', 'high'])[1 + i / 150] FROM generate_series(1, 299) AS g(i);" +
    // A read of the parent answers the rows of the child too.
    " CREATE TABLE kept (state TEXT); CREATE TABLE kept_old () INHERITS (kept);" +
    " INSERT INTO kept SELECT (ARRAY['new', 'paid'])[1 + i % 2] FROM generate_series(1, 200) AS g(i);" +
    " INSERT INTO kept_old SELECT 'refunded' FROM generate_series(1, 200);" +
    // The rows below `far_middle` are another server's, which `reader` has no account on. ANALYZE reads them as the owner.
    " CREATE EXTENSION postgres_fdw;" +
    " CREATE SERVER other_server FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host '127.0.0.1', dbname 'postgres');" +
    " CREATE USER MAPPING FOR postgres SERVER other_server OPTIONS (user 'postgres');" +
    " CREATE TABLE far_top (is_supported TEXT); CREATE TABLE far_middle () INHERITS (far_top);" +
    " CREATE FOREIGN TABLE far_rows () INHERITS (far_middle) SERVER other_server" +
    " OPTIONS (schema_name 'information_schema', table_name 'sql_features');" +
    " GRANT SELECT ON guarded, closed.cases, parted, parted_low, parted_high, kept, kept_old, far_top, far_middle" +
    ` TO ${reader};` +
    " ANALYZE listed; ANALYZE guarded; ANALYZE closed.cases; ANALYZE parted; ANALYZE kept; ANALYZE kept_old;" +
    " ANALYZE far_top; ANALYZE far_middle;"
  );
}

/** What the statement lists of those tables. */
export const LISTED: readonly string[] = [
  "public.kept.state: new, paid, refunded",
  "public.kept_old.state: refunded",
  "public.listed.city: Ankara, İstanbul",
  "public.listed.status: new, paid, sent",
  "public.parted.kind: high, low",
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
