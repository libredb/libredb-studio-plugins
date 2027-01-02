/**
 * The Authorization header of each request: the one a typed credential makes, or a Bearer token that the client of an
 * OAuth2 sign-in asks for, holds for its life and asks for again a minute before its end.
 *
 * The secret goes to the token address the user typed and to no address of an answer, so what the archive itself says
 * of where tokens are given is not read.
 */
import { figureOf, memberOf } from "./answer";
import type { SignIn } from "./connection-options";
import { DicomwebError } from "./errors";
import { createRefreshingValue, type Expiring } from "./refresh";

const EARLY_MS = 60_000;
/** The life of a token whose answer states none. */
const USUAL_LIFE_S = 300;
/** The longest token a header carries behind "Bearer ". */
const TOKEN = /^[\x21-\x7e]{1,8000}$/;
const CLOSED = "The connection was closed before the request was sent.";

/** The answer of the token address, sent by the client. */
export type AskForToken = (signal: AbortSignal) => Promise<unknown>;

export interface Authorization {
  /** The header's value, or undefined where the connection signs in with nothing. */
  get(signal: AbortSignal): Promise<string | undefined>;
  /** Lets go of a header the archive refused; whether another one can be had. */
  refused(header: string): boolean;
  /** The tokens asked for so far that may still be taken. */
  tokens(): readonly string[];
  close(): void;
}

const NO_TOKEN = "The token address answered, and with no bearer token. Check Token address.";
const NO_LIFE = "The token address gave a token, and the expires_in beside it is no number of seconds.";

function tokenIn(answer: unknown): { readonly token: string; readonly livesMs: number } {
  const [token, type] = [memberOf(answer, "access_token"), memberOf(answer, "token_type")];
  const isBearer = typeof type === "string" && type.toLowerCase() === "bearer";
  if (typeof token !== "string" || !TOKEN.test(token) || !isBearer) throw new DicomwebError("connection", NO_TOKEN);
  const stated = memberOf(answer, "expires_in") ?? USUAL_LIFE_S;
  // Some token services write the number as a text.
  const seconds = typeof stated === "string" && /^\d{1,10}$/.test(stated) ? Number(stated) : figureOf(stated);
  if (seconds === undefined || !(seconds > 0)) throw new DicomwebError("connection", NO_LIFE);
  return { token, livesMs: seconds * 1_000 };
}

export function createAuthorization(signIn: SignIn, ask: AskForToken): Authorization {
  if (signIn.by !== "token") {
    const header = signIn.by === "header" ? signIn.authorization : undefined;
    return { get: () => Promise.resolve(header), refused: () => false, tokens: () => [], close() {} };
  }
  let issued: readonly Expiring<string>[] = [];
  const held = createRefreshingValue<string>({
    earlyMs: EARLY_MS,
    now: Date.now,
    timeoutSignal: (ms) => AbortSignal.timeout(ms),
    sentences: { closed: CLOSED },
    async refresh(signal) {
      const { token, livesMs } = tokenIn(await ask(signal));
      const expiresAt = Date.now() + livesMs;
      issued = [...issued.filter((each) => each.expiresAt > Date.now()), { value: token, expiresAt }];
      return { value: `Bearer ${token}`, expiresAt };
    },
  });
  return {
    get: (signal) => held.get(signal),
    refused(header) {
      held.drop(header);
      return true;
    },
    tokens: () => issued.map(({ value }) => value),
    close: () => held.close(),
  };
}
