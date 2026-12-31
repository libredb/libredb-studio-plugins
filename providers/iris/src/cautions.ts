/** Test Connection's cautions: a connection that works, and what the person should know of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Ask } from "./ask";
import { IrisError } from "./errors";
import type { ServerFacts } from "./opening";

export const TESTED: readonly string[] = ["2026.1", "2026.3"];
const CLEAR = "The password crosses the network without TLS, where anyone on the path can read it.";
const WIDE_API =
  "This API can also change code on the server, so the right to use it is more than the right to run SQL. Give the account no more than it needs; on 2026.3 and later that is the resource %Development_IDE.";
const NO_DELIMITED =
  "Delimited identifiers are switched off on this server, so it reads a name in double quotes as a text, and what the tree writes for a table does not work.";
const READ_ONLY =
  "Read-only is held by this package and by what the account may do, not by the server's session. Use an account that may read the database and not write in it.";

/** The syntax error a quoted name is refused with where the server reads it as a text. */
const SYNTAX = -1;

async function takesQuotedNames(ask: Ask): Promise<boolean> {
  try {
    await ask('SELECT 1 AS "a b"', [], 1);
    return true;
  } catch (error) {
    if (error instanceof IrisError && error.facts.code === SYNTAX) return false;
    throw error;
  }
}

export async function checkCautions(
  ask: Ask,
  {
    facts,
    readOnly,
    inTheClear,
  }: { readonly facts: ServerFacts; readonly readOnly: boolean; readonly inTheClear: boolean },
): Promise<readonly CheckCaution[]> {
  const quoted = await takesQuotedNames(ask);
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !TESTED.includes(facts.version),
      "version-not-tested",
      `This server is InterSystems IRIS ${facts.version}. The provider has been tested with ${TESTED.join(" and ")}.`,
    ],
    [inTheClear, "password-in-the-clear", CLEAR],
    [true, "wide-api", WIDE_API],
    [!quoted, "no-delimited-identifiers", NO_DELIMITED],
    [readOnly, "read-only-by-account", READ_ONLY],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
