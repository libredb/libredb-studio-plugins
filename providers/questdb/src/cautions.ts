/** Test Connection's cautions: a connection that works, and what will not be there or is open to others. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { ask, figureOf } from "./answer";
import type { Send } from "./client";
import { hasStatus, whereAnswered } from "./errors";
import type { ServerSettings } from "./opening";

const TESTED_FROM = [9, 3, 5] as const;
const TESTED_TO = [10, 4] as const;
const noSignIn = (can: string): string =>
  `This server asks nobody for a password, so everyone who reaches its port can ${can} its data. Set http.user and http.password in server.conf.`;
const TAKES_NO_WRITES = "This server takes no writes over HTTP: it refuses every statement that changes data.";
const CANNOT_CHECK =
  "This server cannot say what a statement does before it runs, so this read-only connection runs none.";

/** Below 0 where `version` is before `other`, and 0 where it starts with it. */
function compared(version: string, other: readonly number[]): number {
  const parts = version.split(/[.-]/).map(Number);
  return other.map((part, at) => (parts[at] ?? 0) - part).find((difference) => difference !== 0) ?? 0;
}

const isTested = (version: string): boolean => compared(version, TESTED_FROM) >= 0 && compared(version, TESTED_TO) <= 0;

async function suspendedTables(send: Send): Promise<number> {
  const rows = await whereAnswered(ask(send, "SELECT count() n FROM tables() WHERE table_suspended"));
  return figureOf(rows?.[0]?.n) ?? 0;
}

/** Whether the server can say what a statement is, which a read-only connection asks for each. */
async function tellsKinds(send: Send): Promise<boolean> {
  try {
    await send({ route: "validate", sql: "SELECT 1" });
    return true;
  } catch (error) {
    if (hasStatus(error, 404)) return false;
    throw error;
  }
}

export async function checkCautions(
  send: Send,
  { settings, readOnly }: { readonly settings: ServerSettings; readonly readOnly: boolean },
): Promise<readonly CheckCaution[]> {
  const { version, open, takesNoWrites } = settings;
  const [suspended, tells] = await Promise.all([suspendedTables(send), readOnly ? tellsKinds(send) : true]);
  const subject = suspended === 1 ? "One table is" : `${suspended.toLocaleString("en-US")} tables are`;
  const waits = suspended === 1 ? "it" : "them";
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !isTested(version),
      "version-not-tested",
      `This server is QuestDB ${version}. The provider has been tested with 9.3.5 to 10.4.0.`,
    ],
    [open, "no-sign-in", noSignIn(takesNoWrites ? "read" : "read, change and delete")],
    [takesNoWrites, "takes-no-writes", TAKES_NO_WRITES],
    [!tells, "cannot-check-reads", CANNOT_CHECK],
    [
      suspended > 0,
      "suspended-tables",
      `${subject} suspended: what is written to ${waits} waits and does not show. ALTER TABLE ... RESUME WAL goes on.`,
    ],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
