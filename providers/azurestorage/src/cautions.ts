/** What Test Connection says of a sign-in beside that it works, in the sentences the manifest declares. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import type { SignIn } from "./connection-options";
import type { Reached } from "./monitoring";

const DAY_MS = 86_400_000;
const DECLARED = manifest.engines[0]!.cautions;

/** A SAS with a stored policy may say nothing of what it allows or when it ends, and nothing is said of it then. */
export function checkCautions(
  signIn: SignIn,
  { missing }: Pick<Reached, "missing">,
  now: number,
): readonly CheckCaution[] {
  const { permissions = "", ends = Number.POSITIVE_INFINITY } = signIn.method === "sas" ? signIn.sas : {};
  const applies: Readonly<Record<string, boolean>> = {
    "service-refused": missing.length > 0,
    "whole-account": signIn.method === "key",
    "sas-writes": /[^rl]/.test(permissions),
    "sas-ends": ends - now < DAY_MS,
    "token-ends": signIn.method === "token",
  };
  return DECLARED.filter(({ id }) => applies[id]).map(({ id, sentence }) => ({ id, text: sentence }));
}
