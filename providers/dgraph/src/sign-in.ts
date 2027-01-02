/**
 * The token the requests of a user carry. The package signs in once for all who wait, and again where Dgraph takes the
 * token no longer. Dgraph has no logout, so the end of a session forgets the token.
 */
import { DgraphError, notDgraph, sessionClosed } from "./errors";

const TOKEN = /^[\x21-\x7e]{1,8192}$/;
/** How many tokens given up are still looked for in the server's texts. */
const MAX_FORMER = 8;

export interface Tokens {
  /** The token to send with; `signal` ends the wait for it and not the login others may wait for. */
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of a token Dgraph refused. */
  refused(token: string): void;
  /** Every token had so far. */
  had(): readonly string[];
  /** Forgets the token. */
  close(): void;
}

/** What `work` answers, or the failure of a cancelled request once `signal` fires. */
async function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const over = new AbortController();
  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = (): void => reject(new DgraphError("cancelled", "The request was cancelled."));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true, signal: over.signal });
  });
  try {
    return await Promise.race([stopped, work]);
  } finally {
    over.abort();
  }
}

/** `login` signs in and answers the token Dgraph gave. */
export function createTokens(login: () => Promise<unknown>): Tokens {
  let held: Promise<string> | undefined;
  let current: string | undefined;
  let had: readonly string[] = [];
  let closed = false;
  const signIn = async (): Promise<string> => {
    const token = await login();
    if (typeof token !== "string" || !TOKEN.test(token)) throw notDgraph();
    if (closed) throw sessionClosed();
    current = token;
    had = [...had, token].slice(-MAX_FORMER);
    return token;
  };
  return {
    async get(signal) {
      if (closed) throw sessionClosed();
      if (held === undefined) {
        const asked = signIn();
        held = asked;
        // One that failed is no login, so whoever asks next signs in anew.
        asked.catch(() => {
          if (held === asked) held = undefined;
        });
      }
      return orStopped(held, signal);
    },
    refused(token) {
      if (token === current) [held, current] = [undefined, undefined];
    },
    had: () => had,
    close() {
      closed = true;
      [held, current, had] = [undefined, undefined, []];
    },
  };
}
