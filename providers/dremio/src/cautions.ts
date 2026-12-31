/** What Test Connection says beside a successful open, from what the open read; it sends nothing. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";

const OWN_CHECK =
  "Read-only stands on Studio's own check here. On Dremio Enterprise a user who may only select is the guarantee; on the community edition every user is an administrator.";

export function cautionsOf(version: string | undefined, readOnly: boolean): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (version?.startsWith("26.0.") !== true) {
    const said = version === undefined ? "This Dremio states no version." : `This Dremio is ${version}.`;
    cautions.push({ id: "not-measured-version", text: `${said} The package was measured on 26.0.5.` });
  }
  if (readOnly) cautions.push({ id: "own-check-only", text: OWN_CHECK });
  return cautions;
}
