/** Test Connection's cautions: a connection that works, and what is open to others or not known of it. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { GreptimedbError } from "./errors";

const TESTED_FROM = [1, 3, 0] as const;
const TESTED_TO = [1, 3, 3] as const;
const NO_SIGN_IN =
  "This server asks nobody for a password, so everyone who reaches its port can read, change and delete its data. Start it with --user-provider.";
const MAY_WRITE =
  "This connection is read-only, but its user may write. Give it an ro user, so that the server refuses writes too.";

/** A statement that only a user who may write is allowed, and that changes nothing beyond its own request. */
const WRITERS_ONLY = "SET time_zone = 'UTC'";

/** Below 0 where `version` is before `other`, above 0 where it is behind it. */
function compared(version: string, other: readonly number[]): number {
  const parts = version.split(/[.-]/).map(Number);
  return other.map((part, at) => (parts[at] ?? 0) - part).find((difference) => difference !== 0) ?? 0;
}

const isTested = (version: string): boolean =>
  /^[\d.]+$/.test(version) && compared(version, TESTED_FROM) >= 0 && compared(version, TESTED_TO) <= 0;

async function mayWrite(send: Send): Promise<boolean> {
  try {
    await send({ sql: WRITERS_ONLY });
    return true;
  } catch (error) {
    if (error instanceof GreptimedbError && error.kind === "permission") return false;
    throw error;
  }
}

export interface CheckedSession {
  readonly version: string;
  readonly readOnly: boolean;
  /** Whether the connection signs in with a user. */
  readonly isSignedIn: boolean;
}

export async function checkCautions(
  send: Send,
  { version, readOnly, isSignedIn }: CheckedSession,
): Promise<readonly CheckCaution[]> {
  const cautions: CheckCaution[] = [];
  if (!isTested(version)) {
    const text = `This server is GreptimeDB ${version}. The provider has been tested with 1.3.0 and 1.3.3.`;
    cautions.push({ id: "version-not-tested", text });
  }
  if (!isSignedIn) cautions.push({ id: "no-sign-in", text: NO_SIGN_IN });
  else if (readOnly && (await mayWrite(send))) cautions.push({ id: "user-may-write", text: MAY_WRITE });
  return cautions;
}
