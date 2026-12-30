/**
 * The token the package's requests carry. An access token is the one the user typed, and it is never ended. With a
 * user and a password the package signs in once for all who wait, again where Dremio refuses the token, and ends its
 * login with the session: a login lives 30 hours unless the server is set otherwise, so each would stay behind.
 */
import type { SignIn } from "./connection-options";
import { DremioError } from "./errors";
import { notDremio } from "./refusals";
import { secretForms } from "./server-text";
import { within } from "./wait";

const TOKEN = /^[\x21-\x7e]{1,8192}$/;
/** How many tokens given up are still looked for in the server's texts. */
const MAX_FORMER = 8;
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";

export interface SignInInput {
  readonly signIn: SignIn;
  /** Sends the login and answers its body. */
  readonly login: (body: { readonly userName: string; readonly password: string }) => Promise<unknown>;
  /** Ends the login of `token`. */
  readonly logout: (token: string) => Promise<unknown>;
  /** How long the end of the session waits for that. */
  readonly logoutMs: number;
}

export interface Tokens {
  /** The token to send with; `signal` ends the wait for it and not the login others may wait for. */
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of a token Dremio refused; whether another can be had. */
  refused(token: string): boolean;
  /** Every form of the tokens had so far. */
  forms(): readonly string[];
  /** Ends the login where there is one, within a bounded time and without telling a failure. */
  close(): Promise<void>;
}

function tokenOf(answer: unknown): string {
  const { token } = (typeof answer === "object" && answer !== null ? answer : {}) as { readonly token?: unknown };
  if (typeof token !== "string" || !TOKEN.test(token)) throw notDremio();
  return token;
}

/** What `work` answers, or the failure of a cancelled request once `signal` fires. */
async function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const over = new AbortController();
  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = (): void => reject(new DremioError("cancelled", CANCELLED));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true, signal: over.signal });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    over.abort();
  }
}

export function createTokens({ signIn, login, logout, logoutMs }: SignInInput): Tokens {
  if (signIn.kind === "token") {
    const { token } = signIn;
    return { get: () => Promise.resolve(token), refused: () => false, forms: () => [], close: () => Promise.resolve() };
  }
  let held: Promise<string> | undefined;
  let current: string | undefined;
  let had: readonly string[] = [];
  let closed = false;
  const signInOnce = async (): Promise<string> => {
    const token = tokenOf(await login({ userName: signIn.user, password: signIn.password }));
    current = token;
    had = [...had, token].slice(-MAX_FORMER);
    return token;
  };
  return {
    async get(signal) {
      if (closed) throw new DremioError("connection", CLOSED);
      if (held === undefined) {
        const asked = signInOnce();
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
      return true;
    },
    forms: () => secretForms(had),
    async close() {
      closed = true;
      const ended = held?.then(logout).catch(() => undefined);
      held = undefined;
      if (ended !== undefined) await within(logoutMs, ended);
    },
  };
}
