/**
 * The passwords a server refused a short while ago, for all sessions of the process.
 *
 * A server counts wrong passwords and may lock the account behind them, while a host opens sessions of its own accord:
 * one for the editor and one for the tree, and one again for each look at whether the connection is up. So a refused
 * password is not sent to its server again for some minutes, whichever session would send it. Another password, user
 * or server is another sign-in, and is sent at once.
 *
 * What is kept of a sign-in is a keyed digest, whose key is made for this process and leaves it nowhere.
 */
import { createHmac, randomBytes } from "node:crypto";
import { BOUNDS } from "./bounds";
import type { ConnectionOptions } from "./connection-options";
import { LdapError } from "./errors";

const KEY = randomBytes(32);

interface Refusal {
  readonly error: LdapError;
  readonly until: number;
}

/** The refusals by the digest of their sign-in, the oldest first. */
const REFUSED = new Map<string, Refusal>();

/** The digest of a sign-in by password, or undefined for one that sends none. */
function digestOf({ server, signIn }: ConnectionOptions): string | undefined {
  if (signIn.kind !== "simple") return undefined;
  const parts = JSON.stringify([server, signIn.user, signIn.password]);
  return createHmac("sha256", KEY).update(parts).digest("base64");
}

export function keepRefusal(options: ConnectionOptions, error: LdapError): void {
  const digest = digestOf(options);
  if (digest === undefined) return;
  REFUSED.delete(digest);
  REFUSED.set(digest, { error, until: Date.now() + BOUNDS.refusedMs });
  const [oldest] = REFUSED.keys();
  if (REFUSED.size > BOUNDS.refusedSignIns && oldest !== undefined) REFUSED.delete(oldest);
}

/** The failure of a sign-in that was refused a short while ago, or undefined where it may be sent. */
export function keptRefusal(options: ConnectionOptions): LdapError | undefined {
  const digest = digestOf(options);
  const kept = digest === undefined ? undefined : REFUSED.get(digest);
  if (digest === undefined || kept === undefined) return undefined;
  const left = kept.until - Date.now();
  if (left <= 0) {
    REFUSED.delete(digest);
    return undefined;
  }
  const minutes = Math.ceil(left / 60_000);
  const wait = minutes === 1 ? "a minute" : `${minutes} minutes`;
  return new LdapError(
    kept.error.kind,
    `Nothing was sent: this password is tried again in ${wait} at the earliest, so that the server does not lock the account. ${kept.error.message}`,
    kept.error.facts,
  );
}
