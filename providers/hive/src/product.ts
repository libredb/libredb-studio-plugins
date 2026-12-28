/** The product behind a connection, by the name its server gives itself, and what differs by it. */
import type { HiveEngine } from "./connection-options";
import { configError } from "./errors";

/** Apache Hive, Spark SQL behind Apache Kyuubi, or Apache Impala. */
export type ProductId = "hive" | "spark" | "impala";

export interface Product {
  readonly id: ProductId;
  /** The version in the server's cleaned words, `Spark ` in front of Spark's, since Kyuubi says its engine's. */
  readonly version: string;
  /** The product with its version. */
  readonly description: string;
}

/**
 * The product that calls itself `name`, held to the engine the connection was made as.
 *
 * @throws {HiveError} Where the server is the other engine's.
 */
export function productOf(engine: HiveEngine, name: string, version: string): Product {
  const isImpala = name === "Impala";
  if (isImpala && engine === "hive") {
    throw configError("This server is Apache Impala: choose Apache Impala as the connection's type.");
  }
  if (!isImpala && engine === "impala") {
    throw configError("This server is not Apache Impala: choose Apache Hive as the connection's type.");
  }
  if (isImpala) return { id: "impala", version, description: `Apache Impala ${version}` };
  if (name === "Spark SQL") return { id: "spark", version: `Spark ${version}`, description: `Spark ${version}` };
  return { id: "hive", version, description: `Apache Hive ${version}` };
}

/** The major release where it is older than the ones the package was measured with. */
export function olderMajor({ id, version }: Product): number | undefined {
  const major = /^(\d{1,4})\./.exec(version)?.[1];
  // Spark's releases have numbers of their own.
  return id !== "spark" && major !== undefined && Number(major) < 4 ? Number(major) : undefined;
}
