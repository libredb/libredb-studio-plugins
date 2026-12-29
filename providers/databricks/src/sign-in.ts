/**
 * The Bearer tokens the package sends. A personal access token is the one the user typed. A service principal's are
 * asked for with its secret, live an hour, and are asked for again a minute before their end.
 *
 * On a read-only connection of a service principal a statement starts with a token that Databricks itself runs reads
 * alone for. Where Databricks gives none, the run ends: it never falls back to the other token.
 */
import type { SignIn } from "./connection-options";
import { DatabricksError } from "./errors";
import { createRefreshingValue, type Expiring } from "./refresh";
import { notDatabricks, READ_ONLY_SCOPE } from "./refusals";
import { secretForms } from "./server-text";

/** What everything but the start of a read-only statement takes. */
const ORDINARY_SCOPES = "sql unity-catalog:read";
const EARLY_MS = 60_000;
/** The longest token a header carries behind "Bearer ". */
const TOKEN = /^[\x21-\x7e]{1,8000}$/;
const CLOSED = "The connection was closed before the request was sent.";

/** The answer of the token endpoint to a request for `scope`, sent by the client. */
export type AskForToken = (scope: string, signal: AbortSignal) => Promise<Readonly<Record<string, unknown>>>;

/** One of the connection's tokens. */
export interface TokenSource {
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of a token Databricks refused; whether another can be asked for. */
  refused(token: string): boolean;
}

export interface Tokens {
  /** Reads, lists and stops. */
  readonly ordinary: TokenSource;
  /** Starts a statement. */
  readonly statement: TokenSource;
  /** Every form of the tokens asked for so far that may still be taken. */
  forms(): readonly string[];
  close(): void;
}

export interface TokensInput {
  readonly signIn: SignIn;
  readonly readOnly: boolean;
  readonly ask: AskForToken;
}

function tokenOf(answer: Readonly<Record<string, unknown>>): { readonly token: string; readonly livesMs: number } {
  const { access_token: token, token_type: type, expires_in: seconds } = answer;
  const isBearer = typeof type === "string" && type.toLowerCase() === "bearer";
  if (typeof token !== "string" || !TOKEN.test(token) || !isBearer) throw notDatabricks();
  if (typeof seconds !== "number" || !(seconds > 0)) throw notDatabricks();
  return { token, livesMs: seconds * 1_000 };
}

export function createTokens({ signIn, readOnly, ask }: TokensInput): Tokens {
  if (signIn.kind === "token") {
    const typed: TokenSource = { get: () => Promise.resolve(signIn.token), refused: () => false };
    return { ordinary: typed, statement: typed, forms: () => [], close() {} };
  }
  let minted: readonly Expiring<string>[] = [];
  const sourceOf = (scope: string) => {
    const held = createRefreshingValue<string>({
      earlyMs: EARLY_MS,
      now: Date.now,
      timeoutSignal: (ms) => AbortSignal.timeout(ms),
      sentences: { closed: CLOSED },
      async refresh(signal) {
        const { token, livesMs } = tokenOf(await ask(scope, signal));
        const fresh = { value: token, expiresAt: Date.now() + livesMs };
        minted = [...minted.filter(({ expiresAt }) => expiresAt > Date.now()), fresh];
        return fresh;
      },
    });
    return {
      get: (signal: AbortSignal) => held.get(signal),
      refused(token: string) {
        held.drop(token);
        return true;
      },
      close: () => held.close(),
    };
  };
  const ordinary = sourceOf(ORDINARY_SCOPES);
  const statement = readOnly ? sourceOf(READ_ONLY_SCOPE) : ordinary;
  return {
    ordinary,
    statement,
    forms: () => secretForms(minted.map(({ value }) => value)),
    close() {
      ordinary.close();
      statement.close();
    },
  };
}

/**
 * `error` as the failure of a request that did not go out, since its token was not there: nothing came of it. The
 * token was asked for as often as it may be, so the request is not sent again for its sake.
 */
export function beforeSending(error: unknown): unknown {
  if (!(error instanceof DatabricksError)) return error;
  const { passing } = error.facts;
  return new DatabricksError(error.kind, error.message, passing === undefined ? {} : { passing });
}
