/** What an open asks the server first: whether it is reached and lets the account in, and the dialect of the database. */
import { CATALOG } from "./catalog";
import type { Dialect } from "./connection-options";
import { asSentence, SpannerError } from "./errors";
import { type ReadScope, readRows } from "./reads";

const NAMES: Readonly<Record<Dialect, string>> = Object.freeze({ g: "GOOGLE_STANDARD_SQL", p: "POSTGRESQL" });

export const OPENING_SENTENCES = Object.freeze({
  isPostgres:
    "This database has the PostgreSQL dialect. Choose Google Cloud Spanner (PostgreSQL) as the type of the connection.",
  isGoogle: "This database has the GoogleSQL dialect. Choose Google Cloud Spanner as the type of the connection.",
  unknown: "Spanner did not state the dialect of this database.",
  roles: "The account needs the role Cloud Spanner Database Reader, or Database User to write.",
});
const S = OPENING_SENTENCES;

export async function checkDialect(scope: ReadScope, dialect: Dialect): Promise<void> {
  let rows: Awaited<ReturnType<typeof readRows>>;
  try {
    rows = await readRows(scope, CATALOG[dialect].dialect);
  } catch (error) {
    if (!(error instanceof SpannerError) || error.kind !== "permission") throw error;
    throw new SpannerError("permission", `${asSentence(error.message)} ${S.roles}`, error.facts);
  }
  const stated = rows[0]?.[0];
  if (stated === NAMES[dialect]) return;
  if (stated === NAMES.p) throw new SpannerError("config", S.isPostgres);
  if (stated === NAMES.g) throw new SpannerError("config", S.isGoogle);
  throw new SpannerError("connection", S.unknown);
}
