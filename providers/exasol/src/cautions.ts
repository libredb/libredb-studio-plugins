/** Test Connection's cautions: a connection that works, and what a user should know of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { ConnectionOptions } from "./connection-options";
import { isAnswer } from "./errors";
import { countOf } from "./objects";
import { type Read, readOne } from "./reads";

const TESTED_RELEASE = "2026.2";

/** How many rights this user has that go beyond a look: given ones, those of roles, and schemas of their own. */
const RIGHTS_BEYOND_READING = `SELECT (${[
  "SELECT COUNT(*) FROM SYS.EXA_SESSION_PRIVS WHERE PRIVILEGE NOT IN ('CREATE SESSION', 'USE ANY SCHEMA', 'SELECT ANY TABLE', 'SELECT ANY DICTIONARY')",
  "SELECT COUNT(*) FROM SYS.EXA_ROLE_OBJ_PRIVS WHERE PRIVILEGE NOT IN ('SELECT', 'USAGE')",
  "SELECT COUNT(*) FROM SYS.EXA_USER_OBJ_PRIVS WHERE GRANTEE = CURRENT_USER AND PRIVILEGE NOT IN ('SELECT', 'USAGE')",
  "SELECT COUNT(*) FROM SYS.EXA_ALL_SCHEMAS WHERE SCHEMA_OWNER = CURRENT_USER",
].join(") + (")})`;
const PREPROCESSOR = "SELECT SYSTEM_VALUE FROM SYS.EXA_PARAMETERS WHERE PARAMETER_NAME = 'SQL_PREPROCESSOR_SCRIPT'";

export interface CheckedConnection {
  readonly options: Pick<ConnectionOptions, "user" | "password">;
  readonly readOnly: boolean;
  readonly release: string;
}

/** The one cell of `sql`, or undefined where the server refuses it: such a caution is left out. */
async function stated(read: Read, sql: string): Promise<unknown> {
  try {
    return await readOne(read, sql);
  } catch (error) {
    if (isAnswer(error)) return undefined;
    throw error;
  }
}

export async function cautionsOf(
  read: Read,
  { options, readOnly, release }: CheckedConnection,
): Promise<readonly CheckCaution[]> {
  const cautions: CheckCaution[] = [];
  if (options.user.toUpperCase() === "SYS" && options.password === "exasol") {
    cautions.push({
      id: "default-password",
      text: "This connection signs in with the password Exasol is delivered with, which everyone knows. Change it with ALTER USER SYS IDENTIFIED BY.",
    });
  }
  if (readOnly) {
    if ((countOf(await stated(read, RIGHTS_BEYOND_READING)) ?? 0) > 0) {
      cautions.push({
        id: "rights-beyond-reading",
        text: "This user may change data. Studio sends no write on a read-only connection; a user with only CREATE SESSION and SELECT would hold that on the server too.",
      });
    }
    const preprocessor = await stated(read, PREPROCESSOR);
    if (typeof preprocessor === "string" && preprocessor !== "") {
      cautions.push({
        id: "preprocessor-off",
        text: "The administrator set a pre-processor script. Read-only connections run without it.",
      });
    }
  }
  if (!release.startsWith(`${TESTED_RELEASE}.`)) {
    cautions.push({
      id: "version-not-tested",
      text: `This server is Exasol ${release === "" ? "of a version it does not name" : release}. The provider has been tested with ${TESTED_RELEASE}.`,
    });
  }
  return cautions;
}
