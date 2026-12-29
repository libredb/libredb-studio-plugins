/** Test Connection's cautions: a connection that works, and what will not be there or is open to others. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { memberAt } from "./answer";
import type { Send } from "./client";
import { readReach, readStatus } from "./monitoring";
import type { ServerFacts } from "./opening";

const TESTED_FROM = [8, 43, 4] as const;
const TESTED_TO = [10, 11] as const;

/** Below 0 where `version` is before `other`, and 0 where it starts with it. */
function compared(version: string, other: readonly number[]): number {
  const parts = version.split(/[.-]/).map(Number);
  return other.map((part, at) => (parts[at] ?? 0) - part).find((difference) => difference !== 0) ?? 0;
}

const isTested = (version: string): boolean => compared(version, TESTED_FROM) >= 0 && compared(version, TESTED_TO) <= 0;

export async function checkCautions(
  send: Send,
  { facts: { version }, signsIn }: { readonly facts: ServerFacts; readonly signsIn: boolean },
): Promise<readonly CheckCaution[]> {
  const [status, reach] = await Promise.all([readStatus(send), readReach(send)]);
  const silent = reach === undefined ? 0 : reach.nodes - reach.reachable;
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !isTested(version),
      "version-not-tested",
      `This server is rqlite ${version}. The provider has been tested with 8.43.4 to 10.11.1.`,
    ],
    [
      !signsIn || memberAt(status, "http", "auth") === "disabled",
      "no-sign-in",
      "This node asks for no password, so everyone who reaches its port can do what this connection can. Start it with -auth.",
    ],
    [
      status === undefined,
      "no-status",
      "This user has no permission status, so the overview shows only what a query answers.",
    ],
    [
      silent > 0,
      "nodes-unreachable",
      `${silent} of ${reach?.nodes} nodes of the cluster ${silent === 1 ? "does" : "do"} not answer.`,
    ],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
