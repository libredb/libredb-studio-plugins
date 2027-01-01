/**
 * The client secrets a token's server refused, for all sessions of the process.
 *
 * An identity provider counts wrong secrets and may lock the client behind them, while a host opens sessions of its own
 * accord: one for the editor and one for the tree, and one again for each look at whether the connection is up. So a
 * refused secret is not sent to that server again for ten minutes, whichever session would send it, then for thirty,
 * and then for an hour. Another secret, client or server is another sign-in, and is sent at once.
 *
 * What is kept of a secret is what scrypt makes of it with a salt of this process. It is made only where the server
 * refused a secret of this client before, so a sign-in that goes well takes no time for it.
 */
import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import type { ClientCredentials } from "./connection-options";
import { IcebergError } from "./errors";
import { TransportFailure } from "./transport-failures";

/** How long a refused secret is not sent: at first, and at most. Each further refusal makes it three times as long. */
const FIRST_WAIT_MS = 600_000;
const MOST_WAIT_MS = 3_600_000;
/** The most refusals kept. */
const MAX_KEPT = 1_000;

const derive = promisify<string, Buffer, number, Buffer>(scrypt);
const SALT = randomBytes(16);
const derived = (secret: string): Promise<Buffer> => derive(secret, SALT, 32);

interface Refusal {
  /** The server and the client. */
  readonly account: string;
  readonly secret: Buffer;
  readonly error: IcebergError;
  readonly waitMs: number;
  readonly until: number;
}

/** The oldest first. One whose time is over stays, since the next wait is longer than its own. */
let refusals: readonly Refusal[] = [];

/** The sign-in of each account that is out and that the others of the account wait for. */
const out = new Map<string, Promise<unknown>>();

function notSent({ error }: Refusal, left: number): IcebergError {
  const minutes = Math.ceil(left / 60_000);
  const wait = minutes === 1 ? "a minute" : `${minutes} minutes`;
  return new IcebergError(
    error.kind,
    `Nothing was sent: this secret is tried again in ${wait} at the earliest, so that the server does not lock the client. ${error.message}`,
    error.facts,
  );
}

async function send<T>(account: string, secret: string, signIn: () => Promise<T>): Promise<T> {
  let own = refusals.some((each) => each.account === account) ? await derived(secret) : undefined;
  const isOwn = (each: Refusal): boolean => each.account === account && own?.equals(each.secret) === true;
  const known = refusals.find(isOwn);
  const left = known === undefined ? 0 : known.until - Date.now();
  if (known !== undefined && left > 0) throw notSent(known, left);
  try {
    const signedIn = await signIn();
    refusals = refusals.filter((each) => !isOwn(each));
    return signedIn;
  } catch (error) {
    if (error instanceof IcebergError && error.facts.isWrongSecret === true) {
      own ??= await derived(secret);
      const waitMs = known === undefined ? FIRST_WAIT_MS : Math.min(known.waitMs * 3, MOST_WAIT_MS);
      const refusal = { account, secret: own, error, waitMs, until: Date.now() + waitMs };
      refusals = [...refusals.filter((each) => !isOwn(each)), refusal].slice(-MAX_KEPT);
    }
    throw error;
  }
}

/**
 * Does `signIn`, or fails as the server did where it refused this secret a while ago. Where a sign-in of the same
 * client is out it waits for that one first: calls that come together would each send a wrong secret.
 */
export async function signInOnce<T>(
  { endpoint, path, clientId, clientSecret }: ClientCredentials,
  signal: AbortSignal,
  signIn: () => Promise<T>,
): Promise<T> {
  const { scheme, host, port } = endpoint.origin;
  const account = JSON.stringify([scheme, host, port, path, clientId]);
  for (let first = out.get(account); first !== undefined; first = out.get(account)) {
    // oxlint-disable-next-line no-await-in-loop -- one sign-in of a client after another is what the wait is for.
    await first.catch(() => undefined);
    if (signal.aborted) throw new TransportFailure("aborted", "The sign-in was stopped");
  }
  const own = send(account, clientSecret, signIn);
  out.set(account, own);
  try {
    return await own;
  } finally {
    out.delete(account);
  }
}
