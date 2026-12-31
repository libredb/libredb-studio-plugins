/** Test Connection's cautions: a connection that works, and what a user should know of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { SignIn } from "./connection-options";
import { type Engine, productOf } from "./functions";
import { CLUSTER_INACTIVE } from "./refusals";

/** What the server said of itself as the connection was opened. */
export interface ServerFacts {
  /** The version as three numbers, or undefined where the server named none. */
  readonly version: string | undefined;
  readonly engine?: Engine | undefined;
  /** Whether the cluster is active; one that is not carries out no statement. */
  readonly active: boolean;
  /** Whether the server said that it checks no user. */
  readonly signInOff: boolean;
}

/** The versions between the two of Apache Ignite the package is tested with, and GridGain 8.9. */
function isTested(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return (major === 2 && minor >= 16 && minor <= 18) || (major === 8 && minor === 9);
}

export function cautionsOf(
  signIn: SignIn | undefined,
  { version, active, signInOff }: ServerFacts,
): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (!active) cautions.push({ id: "cluster-inactive", text: CLUSTER_INACTIVE });
  if (signIn !== undefined && signInOff) {
    cautions.push({
      id: "sign-in-off",
      text: "This server's own sign-in is off, so User and Password were not checked. Anyone who reaches the port has every right.",
    });
  } else if (signIn?.user === "ignite" && signIn.password === "ignite") {
    cautions.push({
      id: "default-password",
      text: "This connection signs in with the password Ignite is delivered with, which everyone knows. Change it with ALTER USER \"ignite\" WITH PASSWORD '...'.",
    });
  }
  if (active && (version === undefined || !isTested(version))) {
    cautions.push({
      id: "version-not-tested",
      text: `This server is ${productOf(version)} ${version ?? "of a version it does not name"}. The provider has been tested with Apache Ignite 2.16.0 and 2.18.0 and GridGain 8.9.41.`,
    });
  }
  return cautions;
}
