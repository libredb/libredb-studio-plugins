/**
 * Queries that only read, taken from the forms the SOQL reference shows, and texts that may not be sent, each with
 * what it is refused for and where.
 */
import statements from "../fixtures/documented/statements.json";

export const READS: readonly string[] = statements.reads;

export const REFUSED = statements.refused as unknown as readonly (readonly [
  text: string,
  sentence: string,
  at?: string,
])[];
