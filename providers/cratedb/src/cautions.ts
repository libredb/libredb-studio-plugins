/** Test Connection's cautions: a connection that works, and what will not be there or is open to others. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { ask } from "./answer";
import type { Send } from "./client";
import { isOutOfSight } from "./errors";
import { schemaNames } from "./objects";
import type { ServerFacts } from "./opening";
import { shownSentence } from "./shown";

export interface Checked {
  readonly facts: ServerFacts;
  readonly readOnly: boolean;
  /** Whether the connection proves who it is, by a password or by a client certificate. */
  readonly hasProof: boolean;
  /** The schema the connection names. */
  readonly schema: string | undefined;
  readonly filtered: (text: string) => string;
}

/** The user that is there from the start and may do everything. */
const SUPERUSER = "crate";
const TESTED_FROM = [5, 10] as const;
const TESTED_TO = [6, 5] as const;

const SUPERUSER_READS =
  "This connection is read-only in Studio, but its user crate may do everything. Use a user with DQL alone, so that the server refuses writes too.";
/** What is not there without the right to read each of the two tables. */
const WITHOUT = {
  "sys.jobs": "a cancel cannot end a statement on the server",
  "sys.health": "a read that leaves out missing partitions is not noticed",
} as const;

/** Below 0 where `version` is before `other`, and 0 where it starts with it. */
function compared(version: string, other: readonly number[]): number {
  const parts = version.split(/[.-]/).map(Number);
  return other.map((part, at) => (parts[at] ?? 0) - part).find((difference) => difference !== 0) ?? 0;
}

const isTested = (version: string): boolean => compared(version, TESTED_FROM) >= 0 && compared(version, TESTED_TO) <= 0;

async function isReadable(send: Send, table: "jobs" | "health"): Promise<boolean> {
  try {
    await ask(send, `SELECT 1 AS one FROM sys.${table} LIMIT 1`);
    return true;
  } catch (error) {
    if (isOutOfSight(error)) return false;
    throw error;
  }
}

/** The sentence for a user who may not read the tables `names`. */
function notReadable(names: readonly (keyof typeof WITHOUT)[]): string {
  const own = names.includes("sys.jobs") ? "; a user who is no superuser sees only its own statements there" : "";
  const effects = names.map((name) => WITHOUT[name]).join(", and ");
  return `This user may not read ${names.join(" and ")}, so ${effects}. GRANT DQL ON TABLE ${names.join(", ")} lets it${own}.`;
}

export async function checkCautions(
  send: Send,
  { facts: { version, user }, readOnly, hasProof, schema, filtered }: Checked,
): Promise<readonly CheckCaution[]> {
  const [jobs, health, isVisible] = await Promise.all([
    isReadable(send, "jobs"),
    isReadable(send, "health"),
    schema === undefined || schemaNames(send).then((names) => names.includes(schema)),
  ]);
  const shown = (text: string): string => shownSentence(filtered(text));
  const unread = [...(jobs ? [] : (["sys.jobs"] as const)), ...(health ? [] : (["sys.health"] as const))];
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !hasProof,
      "no-password",
      `This server let this connection in as ${shown(user)} without a password. Whoever reaches it from the same address is let in too: have auth.host_based ask every user for one.`,
    ],
    [readOnly && user === SUPERUSER, "superuser", SUPERUSER_READS],
    [
      !isTested(version),
      "version-not-tested",
      `This server is CrateDB ${version}. The provider, and its read-only check with it, has been tested with 5.10.16 and 6.5.4.`,
    ],
    [unread.length > 0, "state-not-readable", notReadable(unread)],
    [!isVisible, "schema-not-visible", `This user sees no table in the schema ${shown(schema ?? "")}.`],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
