/** Test Connection's cautions: a connection that works, and what will not be there or is open to others. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { memberOf } from "./answer";
import type { ServerFacts } from "./opening";

const TESTED = manifest.compatibility[0]!.versions.list;
const OTHER_EDITION =
  "This server is not the open source edition of Proton, and the provider has not been tried with it.";
const NO_PASSWORD =
  "This server lets everyone who reaches its port in as the user default without a password. Give that user a password in users.d.";
const SETTINGS_REFUSED =
  "This user may change no setting. A decimal loses the zeros at its end, and nan and inf show as null.";

/** `about` is what the server says of its own build, or undefined where it says nothing. */
export function cautionsFor(
  { version, level }: ServerFacts,
  signsIn: boolean,
  about: unknown,
): readonly CheckCaution[] {
  const edition = memberOf(memberOf(about, "build"), "edition");
  const cautions: readonly (readonly [boolean, string, string])[] = [
    [
      !TESTED.includes(version),
      "version-not-tested",
      `This server is Proton ${version}. The provider has been tested with ${TESTED.join(" and ")}.`,
    ],
    [typeof edition === "string" && edition !== "oss", "edition-not-tested", OTHER_EDITION],
    [!signsIn, "no-password", NO_PASSWORD],
    [level === 1, "settings-refused", SETTINGS_REFUSED],
  ];
  return cautions.filter(([holds]) => holds).map(([, id, text]) => ({ id, text }));
}
