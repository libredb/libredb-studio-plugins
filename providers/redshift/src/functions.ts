/**
 * The package's function table: the statement that asks for a plan, and the literals an export writes of a value whose
 * text alone would be read back as another one.
 */
import type { PlanStatementFunction, TypedLiteralFunction } from "@libredb/provider-sdk/calls";
import { literalDoubleAndBackslash } from "@libredb/provider-sdk/sql";
import { firstWord, readTokens } from "./tokens";

const PLANNED: ReadonlySet<string | undefined> = new Set(["SELECT", "WITH", "INSERT", "UPDATE", "DELETE"]);

/** Redshift's EXPLAIN plans and never runs, in both modes. */
export const planStatement: PlanStatementFunction = (_format, statement) => {
  const reading = readTokens(statement);
  const { tokens } = reading;
  const makesTable =
    firstWord(reading) === "CREATE" &&
    tokens.slice(1, 4).some(({ text }) => text === "TABLE") &&
    tokens.some(({ kind, text }, index) => kind === "word" && text === "AS" && isQuery(tokens[index + 1]?.text));
  return PLANNED.has(firstWord(reading)) || makesTable ? { statement: `EXPLAIN ${statement}` } : { declined: null };
};

const isQuery = (text: string | undefined): boolean => text === "SELECT" || text === "WITH" || text === "(";

/** A VARBYTE and a SUPER as the server reads them back: a bare text is cast to its own bytes, and to a string. */
export const redshiftLiteral: TypedLiteralFunction = (value, declared) => {
  if (typeof value !== "string") return null;
  if (declared === "varbyte" && /^(?:[0-9a-f]{2})*$/i.test(value)) return `FROM_HEX('${value}')`;
  if (declared === "super") return `JSON_PARSE(${literalDoubleAndBackslash(value)})`;
  return null;
};

export const REDSHIFT_FUNCTIONS = Object.freeze({
  redshift: Object.freeze({ planStatement, redshiftLiteral }),
});
