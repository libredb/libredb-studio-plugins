/**
 * The types `information_schema.columns` does not name, read by the agent's own column read (`catalogColumns`) through a
 * read-only session, for the live checks of both servers.
 */
import { literalStandard } from "@libredb/provider-sdk/sql";
import { captureBuild, catalogColumns } from "../../src/overlay";
import type { PostgresSession } from "../../src/session";

/** The statements that make a table of such types and let `reader` read it. */
export function typedTable(reader: string): string {
  // Together more characters than a type is written with.
  const labels = Array.from({ length: 130 }, (_, index) => `'${String(index).padStart(63, "x")}'`);
  return (
    " CREATE TYPE mood AS ENUM ('new', 'it''s paid', 'İptal');" +
    ` CREATE TYPE long_mood AS ENUM (${labels.join(", ")});` +
    " CREATE TABLE typed (note TEXT PRIMARY KEY, mood mood, moods mood[], long_mood long_mood, tags TEXT[]," +
    " prices NUMERIC(10,2)[]);" +
    ` GRANT SELECT ON typed TO ${reader};`
  );
}

/** Each column with its type and, where the catalog's word for it is another, that word. */
const EXPECTED = [
  "note text",
  "mood enum('new','it''s paid','İptal') USER-DEFINED",
  "moods mood[] ARRAY",
  "long_mood long_mood USER-DEFINED",
  "tags text[] ARRAY",
  "prices numeric(10,2)[] ARRAY",
];

/** Reads the columns of that table as the agent does, and throws where one has another type than expected. */
export async function checkTypedColumns(
  session: PostgresSession,
  budget: Parameters<PostgresSession["queryReadOnly"]>[1],
): Promise<void> {
  const { rows } = await session.queryReadOnly(
    catalogColumns({ kind: "columns", table: "typed" }, literalStandard),
    budget,
  );
  const read = captureBuild(new Map([["columns", rows as Record<string, unknown>[]]]), () => undefined);
  const columns = read.get("public.typed")?.columns ?? [];
  const seen = columns.map(({ name, type, baseType }) => [name, type, ...(baseType ? [baseType] : [])].join(" "));
  if (seen.join("\n") !== EXPECTED.join("\n")) throw new Error(`the column read says ${JSON.stringify(seen)}`);
  console.log("ok   the agent's column read names an enumeration's labels and each array's type");
}
