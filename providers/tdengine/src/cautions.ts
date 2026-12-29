/** Test Connection's cautions: a connection that works, and what a user should know of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { ConnectionOptions } from "./connection-options";

/** The versions between the two the package is tested with. */
function isTested(version: string): boolean {
  const [major = 0, minor = 0, patch = 0, build = 0] = version.split(".").map(Number);
  if (major !== 3 || minor > 4) return false;
  return minor === 4 || (minor === 3 && (patch > 8 || (patch === 8 && build >= 8)));
}

export function cautionsOf(
  { user, password }: Pick<ConnectionOptions, "user" | "password">,
  version: string | undefined,
): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (user === "root" && password === "taosdata") {
    cautions.push({
      id: "default-password",
      text: "This connection signs in with the password TDengine is delivered with, which everyone knows. Change it with ALTER USER root PASS '...'.",
    });
  }
  if (version === undefined || !isTested(version)) {
    cautions.push({
      id: "version-not-tested",
      text: `This server is TDengine ${version ?? "of a version it does not name"}. The provider has been tested with 3.3.8.8 and 3.4.4.2.`,
    });
  }
  return cautions;
}
