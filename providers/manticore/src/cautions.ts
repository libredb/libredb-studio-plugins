/** Test Connection's cautions: a connection that works, and what is open to others. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Client, RequestBounds } from "./client";
import { VERSION } from "./opening";

const TESTED_FROM = [27, 1, 5] as const;
const TESTED_TO = [32] as const;
const NO_SIGN_IN =
  "This server asks nobody for a password, so everyone who reaches its port can read, change and delete its data. Manticore has users since version 27: auth = 1 in its configuration.";
const IGNORED = "This server answers without a password as well, so the user you gave is not checked.";

/** Below 0 where `version` is before `other`, and 0 where it starts with it. */
function compared(version: string, other: readonly number[]): number {
  const parts = version.split(".").map(Number);
  return other.map((part, at) => (parts[at] ?? 0) - part).find((difference) => difference !== 0) ?? 0;
}

const isTested = (version: string): boolean => compared(version, TESTED_FROM) >= 0 && compared(version, TESTED_TO) <= 0;

export async function checkCautions(
  client: Client,
  { version, signsIn, bounds }: { readonly version: string; readonly signsIn: boolean; readonly bounds: RequestBounds },
): Promise<readonly CheckCaution[]> {
  const ignored = signsIn && (await client.answersWithoutSignIn(VERSION, bounds));
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !isTested(version),
      "version-not-tested",
      `This server is Manticore ${version}. The provider has been tested with 27.1.5 to 32.1.3.`,
    ],
    [!signsIn, "no-sign-in", NO_SIGN_IN],
    [ignored, "sign-in-ignored", IGNORED],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
