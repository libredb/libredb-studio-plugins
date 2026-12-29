/**
 * The two products this package serves, each an engine id of the manifest: Trino, and Presto, which it came from and
 * whose client protocol is the same but for its headers' prefix.
 *
 * What the wire needs of a product is its dialect (`transport.ts`), what the statements and sentences need is here, and
 * no other file asks which product a session is on: it reads the member that says what differs.
 */
import type { ComposedObjectModel } from "@libredb/provider-sdk/manifest";
import { TrinoConfigError } from "./errors";
import { type ProductStatements, TRINO_ACTIVE_QUERY_SQL, TRINO_QUERY_RATE_SQL, TRINO_STATEMENTS } from "./introspect";
import { objectModelOf, TRINO_OBJECT_MODEL } from "./objects";
import { PRESTO_DIALECT, TRINO_DIALECT, type TrinoDialect, type TrinoDialectId } from "./transport";

export interface Product {
  readonly dialect: TrinoDialect;
  readonly model: ComposedObjectModel;
  readonly statements: ProductStatements;
  /** Why the product opens no session for an agent's statements, where it opens none. */
  readonly closedAgent?: string;
  /**
   * Set where a read-only connection is held by the package's own reader of statements and by a read-only transaction
   * of the server, as the manifest's `guarded` says.
   */
  readonly guardsWrites?: true;
  /** What the version of every release looks like, for a product whose server is asked for it at the open. */
  readonly versionForm?: RegExp;
  /** The end of what the other product's server answers this one's requests with, and what the user is then told. */
  readonly otherServer: { readonly answer: string; readonly sentence: string };
}

function otherServer(name: string, answer: string): Product["otherServer"] {
  return { answer, sentence: `This server is ${name}: choose ${name} as the connection's type.` };
}

const TRINO: Product = Object.freeze({
  dialect: TRINO_DIALECT,
  model: TRINO_OBJECT_MODEL,
  statements: TRINO_STATEMENTS,
  otherServer: otherServer("Presto", "User must be set"),
});

/**
 * Presto's own statements, measured on 0.300 and 0.287. `connector_name` is no column of 0.287's catalog list. On 0.300
 * `created` is a timestamp without a zone that holds UTC, so its text says so only once the zone is added. SHOW STATS
 * answers for a table and not for a view.
 */
const PRESTO_STATEMENTS: ProductStatements = Object.freeze({
  productName: PRESTO_DIALECT.displayName,
  catalogList: 'SELECT catalog_name AS "catalogName" FROM system.metadata.catalogs ORDER BY catalog_name',
  queryRate: TRINO_QUERY_RATE_SQL.replace("trino.execution", "com.facebook.presto.execution"),
  activeQueries: TRINO_ACTIVE_QUERY_SQL.replace("to_iso8601(created)", "to_iso8601(created AT TIME ZONE 'UTC')"),
  listsMaterializedViews: false,
  tablesWithStatistics: "table_type <> 'VIEW'",
  noRowCounts:
    "Presto answers SHOW STATS with a null row count until ANALYZE has run, and for every connector that supplies none.",
});

const PRESTO: Product = Object.freeze({
  dialect: PRESTO_DIALECT,
  model: objectModelOf("presto"),
  statements: PRESTO_STATEMENTS,
  closedAgent: "Agent mode is closed for Presto: this provider proves no read-only boundary on it. Nothing was sent.",
  guardsWrites: true,
  versionForm: /^0\./,
  otherServer: otherServer("Trino", "Basic authentication or X-Trino-Original-User or X-Trino-User must be sent"),
});

export const PRODUCTS: Readonly<Record<TrinoDialectId, Product>> = Object.freeze({ trino: TRINO, presto: PRESTO });

/** The product of an open's engine id. */
export function productOf(engine: string): Product {
  if (!Object.hasOwn(PRODUCTS, engine)) throw new TrinoConfigError(`This package serves no engine "${engine}"`);
  return PRODUCTS[engine as TrinoDialectId];
}
