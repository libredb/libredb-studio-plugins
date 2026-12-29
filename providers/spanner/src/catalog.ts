/**
 * The package's own statements over the catalog, in both dialects. Each takes its values as parameters: `@type`,
 * `@schema` and `@name` in GoogleSQL, and `$1` to `$3` in PostgreSQL's dialect. A name that is null means every
 * object. One row more than a list may hold is asked for, so a longer list is seen.
 */
import type { Dialect } from "./connection-options";

export interface Catalog {
  readonly dialect: string;
  /** Left out where the dialect's tree has no schemas, or no objects of the kind. */
  readonly schemas: string | undefined;
  /** How many tables and indexes there are, in one row. */
  readonly sizes: string;
  readonly relations: string;
  readonly changeStreams: string;
  readonly sequences: string;
  readonly graphs: string | undefined;
  readonly models: string | undefined;
  readonly functions: string;
  readonly columns: string;
  readonly indexes: string;
  readonly foreignKeys: string;
}

const G_SYS = "('INFORMATION_SCHEMA', 'SPANNER_SYS')";
const P_SYS = "('information_schema', 'spanner_sys', 'pg_catalog')";
const G: Catalog = Object.freeze({
  schemas: undefined,
  dialect:
    "SELECT o.OPTION_VALUE FROM INFORMATION_SCHEMA.DATABASE_OPTIONS AS o WHERE o.OPTION_NAME = 'database_dialect'",
  sizes: `SELECT (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES AS t WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA NOT IN ${G_SYS}), (SELECT COUNT(*) FROM INFORMATION_SCHEMA.INDEXES AS i WHERE i.TABLE_SCHEMA NOT IN ${G_SYS})`,
  relations: `SELECT t.TABLE_SCHEMA, t.TABLE_NAME FROM INFORMATION_SCHEMA.TABLES AS t WHERE t.TABLE_TYPE = @type AND t.TABLE_SCHEMA NOT IN ${G_SYS} ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME LIMIT 10001`,
  changeStreams:
    "SELECT c.CHANGE_STREAM_SCHEMA, c.CHANGE_STREAM_NAME FROM INFORMATION_SCHEMA.CHANGE_STREAMS AS c ORDER BY 1, 2 LIMIT 10001",
  sequences: "SELECT s.SCHEMA, s.NAME FROM INFORMATION_SCHEMA.SEQUENCES AS s ORDER BY 1, 2 LIMIT 10001",
  graphs:
    "SELECT g.PROPERTY_GRAPH_SCHEMA, g.PROPERTY_GRAPH_NAME FROM INFORMATION_SCHEMA.PROPERTY_GRAPHS AS g ORDER BY 1, 2 LIMIT 10001",
  models: "SELECT m.MODEL_SCHEMA, m.MODEL_NAME FROM INFORMATION_SCHEMA.MODELS AS m ORDER BY 1, 2 LIMIT 10001",
  functions:
    "SELECT r.ROUTINE_SCHEMA, r.ROUTINE_NAME FROM INFORMATION_SCHEMA.ROUTINES AS r WHERE r.ROUTINE_SCHEMA NOT IN ('', 'INFORMATION_SCHEMA', 'SPANNER_SYS') ORDER BY 1, 2 LIMIT 10001",
  columns:
    "SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.SPANNER_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.GENERATION_EXPRESSION FROM INFORMATION_SCHEMA.TABLES AS t JOIN INFORMATION_SCHEMA.COLUMNS AS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME WHERE t.TABLE_TYPE = @type AND t.TABLE_SCHEMA NOT IN ('INFORMATION_SCHEMA', 'SPANNER_SYS') AND (@name IS NULL OR (t.TABLE_SCHEMA = @schema AND t.TABLE_NAME = @name)) ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION",
  indexes:
    "SELECT i.TABLE_SCHEMA, i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.IS_UNIQUE, i.SPANNER_IS_MANAGED, k.COLUMN_NAME, k.ORDINAL_POSITION FROM INFORMATION_SCHEMA.INDEXES AS i JOIN INFORMATION_SCHEMA.INDEX_COLUMNS AS k ON k.TABLE_SCHEMA = i.TABLE_SCHEMA AND k.TABLE_NAME = i.TABLE_NAME AND k.INDEX_NAME = i.INDEX_NAME WHERE i.TABLE_SCHEMA NOT IN ('INFORMATION_SCHEMA', 'SPANNER_SYS') AND k.ORDINAL_POSITION IS NOT NULL AND (@name IS NULL OR (i.TABLE_SCHEMA = @schema AND i.TABLE_NAME = @name)) ORDER BY i.TABLE_SCHEMA, i.TABLE_NAME, i.INDEX_NAME, k.ORDINAL_POSITION",
  foreignKeys:
    "SELECT f.TABLE_SCHEMA, f.TABLE_NAME, f.COLUMN_NAME, u.TABLE_SCHEMA, u.TABLE_NAME, u.COLUMN_NAME, r.CONSTRAINT_NAME FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS AS r JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE AS f ON f.CONSTRAINT_SCHEMA = r.CONSTRAINT_SCHEMA AND f.CONSTRAINT_NAME = r.CONSTRAINT_NAME JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE AS u ON u.CONSTRAINT_SCHEMA = r.UNIQUE_CONSTRAINT_SCHEMA AND u.CONSTRAINT_NAME = r.UNIQUE_CONSTRAINT_NAME AND u.ORDINAL_POSITION = f.POSITION_IN_UNIQUE_CONSTRAINT WHERE (@name IS NULL OR (f.TABLE_SCHEMA = @schema AND f.TABLE_NAME = @name)) ORDER BY f.TABLE_SCHEMA, f.TABLE_NAME, r.CONSTRAINT_NAME, f.ORDINAL_POSITION",
});
const P: Catalog = Object.freeze({
  dialect:
    "SELECT o.option_value FROM information_schema.database_options AS o WHERE o.option_name = 'database_dialect'",
  schemas: `SELECT s.schema_name FROM information_schema.schemata AS s WHERE s.schema_name NOT IN ${P_SYS} ORDER BY s.schema_name LIMIT 1001`,
  sizes: `SELECT (SELECT COUNT(*) FROM information_schema.tables AS t WHERE t.table_type = 'BASE TABLE' AND t.table_schema NOT IN ${P_SYS}), (SELECT COUNT(*) FROM information_schema.indexes AS i WHERE i.table_schema NOT IN ${P_SYS})`,
  relations:
    "SELECT t.table_schema, t.table_name FROM information_schema.tables AS t WHERE t.table_type = $1 AND t.table_schema = $2 ORDER BY t.table_name LIMIT 10001",
  changeStreams:
    "SELECT c.change_stream_schema, c.change_stream_name FROM information_schema.change_streams AS c WHERE c.change_stream_schema = $1 ORDER BY 2 LIMIT 10001",
  sequences:
    "SELECT s.sequence_schema, s.sequence_name FROM information_schema.sequences AS s WHERE s.sequence_schema = $1 ORDER BY 2 LIMIT 10001",
  graphs: undefined,
  models: undefined,
  functions:
    "SELECT r.routine_schema, r.routine_name FROM information_schema.routines AS r WHERE r.routine_schema = $1 ORDER BY 2 LIMIT 10001",
  columns:
    "SELECT c.table_schema, c.table_name, c.column_name, c.spanner_type, c.is_nullable, c.column_default, c.generation_expression FROM information_schema.tables AS t JOIN information_schema.columns AS c ON c.table_schema = t.table_schema AND c.table_name = t.table_name WHERE t.table_type = $1 AND t.table_schema = $2 AND ($3::text IS NULL OR t.table_name = $3) ORDER BY c.table_name, c.ordinal_position",
  indexes:
    "SELECT i.table_schema, i.table_name, i.index_name, i.index_type, i.is_unique, i.spanner_is_managed, k.column_name, k.ordinal_position FROM information_schema.indexes AS i JOIN information_schema.index_columns AS k ON k.table_schema = i.table_schema AND k.table_name = i.table_name AND k.index_name = i.index_name WHERE i.table_schema = $1 AND k.ordinal_position IS NOT NULL AND ($2::text IS NULL OR i.table_name = $2) ORDER BY i.table_name, i.index_name, k.ordinal_position",
  foreignKeys:
    "SELECT f.table_schema, f.table_name, f.column_name, u.table_schema, u.table_name, u.column_name, r.constraint_name FROM information_schema.referential_constraints AS r JOIN information_schema.key_column_usage AS f ON f.constraint_schema = r.constraint_schema AND f.constraint_name = r.constraint_name JOIN information_schema.key_column_usage AS u ON u.constraint_schema = r.unique_constraint_schema AND u.constraint_name = r.unique_constraint_name AND u.ordinal_position = f.position_in_unique_constraint WHERE f.table_schema = $1 AND ($2::text IS NULL OR f.table_name = $2) ORDER BY f.table_name, r.constraint_name, f.ordinal_position",
});

export const CATALOG: Readonly<Record<Dialect, Catalog>> = Object.freeze({ g: G, p: P });
