/**
 * The passwords a server refused, for all sessions of the process.
 *
 * A server counts wrong passwords and may lock the account behind them, while a host opens sessions of its own accord:
 * one for the editor and one for the tree, and one again for each look at whether the connection is up. So a refused
 * password is not sent to its server again for ten minutes, whichever session would send it, and for three times as
 * long after each further refusal, since a count that goes back with the time does so only where no wrong password
 * comes in between. Another password, user or server is another sign-in, and is sent at once.
 *
 * What is kept of a password is what scrypt makes of it with a salt of this process. It is made only where the server
 * refused a password of this user before, so a sign-in that goes well takes no time for it.
 */
import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { BOUNDS } from "./bounds";
import type { ConnectionOptions } from "./connection-options";
import { LdapError } from "./errors";

const derive = promisify<string, Buffer, number, Buffer>(scrypt);
const SALT = randomBytes(16);
const derived = (password: string): Promise<Buffer> => derive(password, SALT, 32);

interface Refusal {
  /** The server and the user. */
  readonly account: string;
  readonly password: Buffer;
  readonly error: LdapError;
  /** How long the password is not sent, and until when. */
  readonly waitMs: number;
  readonly until: number;
}

/** The oldest first. One whose time is over stays, since the next wait is longer than its own. */
let refusals: readonly Refusal[] = [];

/** The sign-in of each account that is out and that the others of the account wait for. */
const out = new Map<string, Promise<unknown>>();

function notSent({ error }: Refusal, left: number): LdapError {
  const minutes = Math.ceil(left / 60_000);
  const wait = minutes === 1 ? "a minute" : `${minutes} minutes`;
  return new LdapError(
    error.kind,
    `Nothing was sent: this password is tried again in ${wait} at the earliest, so that the server does not lock the account. ${error.message}`,
    error.facts,
  );
}

async function send<T>(account: string, password: string, signIn: () => Promise<T>): Promise<T> {
  let own = refusals.some((each) => each.account === account) ? await derived(password) : undefined;
  const isOwn = (each: Refusal): boolean => each.account === account && own?.equals(each.password) === true;
  const known = refusals.find(isOwn);
  const left = known === undefined ? 0 : known.until - Date.now();
  if (known !== undefined && left > 0) throw notSent(known, left);
  try {
    const signedIn = await signIn();
    refusals = refusals.filter((each) => !isOwn(each));
    return signedIn;
  } catch (error) {
    if (error instanceof LdapError && error.facts.isWrongPassword === true) {
      own ??= await derived(password);
      const waitMs = known === undefined ? BOUNDS.refusedMs : Math.min(known.waitMs * 3, BOUNDS.refusedMostMs);
      const refusal = { account, password: own, error, waitMs, until: Date.now() + waitMs };
      refusals = [...refusals.filter((each) => !isOwn(each)), refusal].slice(-BOUNDS.refusedSignIns);
    }
    throw error;
  }
}

/**
 * Does `signIn`, or fails as the server did where it refused this password a while ago. Where a sign-in of the same
 * account is out, `behind` waits for it first: calls that come together would each send a wrong password.
 */
export async function signInOnce<T>(
  { server, signIn: by }: ConnectionOptions,
  behind: (out: Promise<unknown>) => Promise<void>,
  signIn: () => Promise<T>,
): Promise<T> {
  if (by.kind !== "simple") return signIn();
  const account = JSON.stringify([server, by.user]);
  const first = out.get(account);
  if (first !== undefined) await behind(first);
  const own = send(account, by.password, signIn);
  const isFirst = !out.has(account);
  if (isFirst) out.set(account, own);
  try {
    return await own;
  } finally {
    if (isFirst) out.delete(account);
  }
}
