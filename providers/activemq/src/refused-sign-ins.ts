/**
 * The passwords a broker refused, for all sessions of the process.
 *
 * A broker counts wrong passwords by the address they come from, and Studio is one address for all its users, while a
 * host opens sessions of its own accord: one for the editor and one for the tree, and one again for each look at
 * whether the connection is up. So a refused password is not sent to its broker again for ten minutes, whichever
 * session would send it, and for three times as long after each further refusal. Another password, user, path or broker
 * is another sign-in, and is sent at once.
 *
 * What is kept of a password is what scrypt makes of it with a salt of this process. It is made only where the broker
 * refused a password of this user before, so a sign-in that goes well takes no time for it.
 */
import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { BOUNDS } from "./bounds";
import { ActivemqError } from "./errors";

const derive = promisify<string, Buffer, number, Buffer>(scrypt);
const SALT = randomBytes(16);

interface Refusal {
  /** The broker, its path and the user. */
  readonly account: string;
  readonly password: Buffer;
  readonly error: ActivemqError;
  /** How long the password is not sent, and until when. */
  readonly waitMs: number;
  readonly until: number;
}

/** The oldest first. One whose time is over stays, since the next wait is longer than its own. */
let refusals: readonly Refusal[] = [];

/** A request that is out, and whether it opens a session. */
export interface Before {
  readonly answer: Promise<unknown>;
  readonly isOpening: boolean;
}

/** The sign-in of each account that is out and that the others of the account wait for. */
const out = new Map<string, Before>();

function notSent({ error }: Refusal, left: number): ActivemqError {
  const minutes = Math.ceil(left / 60_000);
  const wait = minutes === 1 ? "a minute" : `${minutes} minutes`;
  return new ActivemqError(
    error.kind,
    `Nothing was sent: this password is tried again in ${wait} at the earliest, so that the broker does not shut Studio's address out. ${error.message}`,
  );
}

/** What every request of one client goes through. */
export interface SignIn {
  /**
   * Sends a request, or fails as the broker did where it refused this password a while ago.
   *
   * Requests that go out together would each send a wrong password. So where the broker has not taken the password of
   * this session a moment ago and one of the same account is out, `behind` waits for that one first. It fails where
   * the request may wait no longer, and comes back where the request is to go all the same. `isOpening` is what those
   * behind this request are told of it.
   */
  send<T>(behind: (before: Before) => Promise<void>, request: () => Promise<T>, isOpening?: boolean): Promise<T>;
}

export function signInOf(account: string, password: string): SignIn {
  let made: Promise<Buffer> | undefined;
  let takenAt = Number.NEGATIVE_INFINITY;
  const isTaken = (): boolean => Date.now() - takenAt < BOUNDS.takenMs;
  const derived = (): Promise<Buffer> => (made ??= derive(password, SALT, 32));

  async function attempt<T>(request: () => Promise<T>): Promise<T> {
    let own = refusals.some((each) => each.account === account) ? await derived() : undefined;
    const isOwn = (each: Refusal): boolean => each.account === account && own?.equals(each.password) === true;
    const known = refusals.find(isOwn);
    const left = known === undefined ? 0 : known.until - Date.now();
    if (known !== undefined && left > 0) throw notSent(known, left);
    try {
      const answered = await request();
      takenAt = Date.now();
      if (known !== undefined) refusals = refusals.filter((each) => !isOwn(each));
      return answered;
    } catch (error) {
      if (error instanceof ActivemqError && error.kind === "authentication") {
        own ??= await derived();
        const before = refusals.find(isOwn);
        const waitMs = before === undefined ? BOUNDS.refusedMs : Math.min(before.waitMs * 3, BOUNDS.refusedMostMs);
        // Another request of the same password that was out at the same time said nothing new.
        if (before === undefined || before === known) {
          const refusal = { account, password: own, error, waitMs, until: Date.now() + waitMs };
          refusals = [...refusals.filter((each) => !isOwn(each)), refusal].slice(-BOUNDS.refusedSignIns);
        }
      }
      throw error;
    }
  }

  return {
    async send(behind, request, isOpening = false) {
      let waitedFor: Before | undefined;
      for (let before = out.get(account); before !== undefined && before !== waitedFor && !isTaken();) {
        // oxlint-disable-next-line no-await-in-loop -- one behind the other, so the next reads what the one before met.
        await behind(before);
        waitedFor = before;
        before = out.get(account);
      }
      const answer = attempt(request);
      const own = { answer, isOpening };
      out.set(account, own);
      try {
        return await answer;
      } finally {
        if (out.get(account) === own) out.delete(account);
      }
    },
  };
}
