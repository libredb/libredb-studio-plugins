/** Test Connection's cautions: a connection that works, and what a user should know of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { type ConnectionOptions, DELIVERED_PASSWORD } from "./connection-options";

/** The version lines the package is tested with. */
const TESTED = /^(?:1\.3|2\.0)\.\d+$/;

export function cautionsOf(
  { user, password }: Pick<ConnectionOptions, "user" | "password">,
  version: string | undefined,
): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (user === "root" && password === DELIVERED_PASSWORD) {
    cautions.push({
      id: "default-password",
      text: "This connection signs in with the password IoTDB is delivered with, which everyone knows. Change it with ALTER USER root SET PASSWORD '...'.",
    });
  }
  if (version === undefined || !TESTED.test(version)) {
    cautions.push({
      id: "version-not-tested",
      text: `This server is IoTDB ${version ?? "of a version it does not name"}. The provider has been tested with 1.3.7 and 2.0.12.`,
    });
  }
  return cautions;
}
