/** Test Connection's cautions: a connection that works, and what it stands on or is without. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { ask, listOf, textOf } from "./ask";
import { isRefusal } from "./errors";
import type { Send } from "./grpc-client";
import type { Scope } from "./names";
import type { ServerVersion } from "./opening";

const TESTED = ["3.3.5", "4.1.5"];
const READ_ONLY_ROLE = "VIEWER";

export interface CheckedSession {
  readonly version: ServerVersion;
  readonly readOnly: boolean;
  readonly scope: Scope;
  readonly heldTo: Scope;
  /** The name a password signs in with; empty for a token. */
  readonly user: string;
}

/** Whether the server's own list says that the user may write; false where it does not say. */
async function mayWrite(send: Send, { heldTo, user }: CheckedSession): Promise<boolean> {
  const level = heldTo.database !== undefined ? "DB" : heldTo.namespace !== undefined ? "NS" : "ROOT";
  try {
    const users = listOf(await ask(send, `INFO FOR ${level} STRUCTURE`, heldTo), "users");
    const roles = listOf(
      users.find((each) => textOf(each, "name") === user),
      "roles",
    );
    return roles.some((role) => typeof role === "string" && role.toUpperCase() !== READ_ONLY_ROLE);
  } catch (error) {
    if (isRefusal(error)) return false;
    throw error;
  }
}

export async function checkCautions(send: Send, session: CheckedSession): Promise<readonly CheckCaution[]> {
  const { version, readOnly, scope, user } = session;
  const withoutBlock = readOnly && !version.readOnlyBlock;
  const writes = readOnly && version.readOnlyBlock && user !== "" && (await mayWrite(send, session));
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !TESTED.includes(version.text),
      "version-not-tested",
      `This server is SurrealDB ${version.text}. The provider has been tested with ${TESTED.join(" and ")}.`,
    ],
    [
      withoutBlock,
      "no-read-only-block",
      `SurrealDB ${version.text} has no read-only transaction, so this read-only connection stands on Studio's own check. Sign in as a user with the role VIEWER to have the server refuse writes as well.`,
    ],
    [
      writes,
      "may-write",
      "This read-only connection is signed in as a user who may write. A user with the role VIEWER is a second hold.",
    ],
    [
      scope.database === undefined,
      "no-database",
      "No Namespace and Database is chosen, so a text has to begin with USE NS ... DB ...;",
    ],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
