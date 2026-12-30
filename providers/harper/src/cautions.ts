/** Test Connection's cautions: a connection that works, and what will not be there or is not held by the server. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { whereAnswered } from "./errors";
import { readTree } from "./objects";
import { type ServerFacts, shownVersion } from "./opening";

const TESTED = /^5\.[34]\./;

export async function checkCautions(
  send: Send,
  { facts, readOnly }: { readonly facts: ServerFacts; readonly readOnly: boolean },
): Promise<readonly CheckCaution[]> {
  const tree = await whereAnswered(readTree(send));
  const { mayWrite, superUser, version } = facts;
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !TESTED.test(version ?? ""),
      "version-not-tested",
      `This server is Harper ${shownVersion(facts)}. The provider has been tested with 5.3.7 and 5.4.6.`,
    ],
    [
      readOnly && !superUser && mayWrite === true,
      "role-may-write",
      "The role of this user may write, so read-only is held by this package alone. Give the user a role that may only read.",
    ],
    [
      readOnly && mayWrite === undefined,
      "role-unknown",
      "The role of this user does not allow it to ask for its own rights. If it may write, read-only is held by this package alone.",
    ],
    [
      tree === undefined,
      "tables-unknown",
      "The role of this user does not allow it to ask for the tables, so the tree cannot show them. A statement on a table it has rights on works.",
    ],
    [
      tree?.every(({ tables }) => tables.length === 0) === true,
      "no-tables",
      "This user sees no table. A role sees the tables it has rights on.",
    ],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
