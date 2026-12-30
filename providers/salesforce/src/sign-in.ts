/**
 * The access token, which only this module and the client hold. It is asked for with the client credentials of an
 * external client app and kept until Salesforce says that its session ended: the answer states no lifetime. The answer
 * also names an address to call and who the app runs as; neither is used, kept or shown.
 *
 * Each token has a transport of its own that carries it, so a request always has the token it was given and a refusal
 * lets go of that one. A token is not revoked when the connection closes, since another connection of the same app may
 * share its session.
 */
import { notSalesforce } from "./refusals";
import { type SharedValue, sharedValue } from "./refresh";
import { secretForms } from "./server-text";

export const TOKEN_TIMEOUT_MS = 30_000;
/** What a header carries behind "Bearer ". */
const TOKEN = /^[\x21-\x7e]{1,8000}$/;
/** How many sessions are kept: the one in use, and those of requests that may still be out. */
const MAX_KEPT = 4;

export interface Session<Transport> {
  readonly transport: Transport;
  /** Every form of the token a server's text is searched for. */
  readonly secretForms: readonly string[];
}

export interface Sessions<Transport> extends SharedValue<Session<Transport>> {
  /** Every form of the tokens of the last sessions. */
  secretForms(): readonly string[];
}

export interface SessionsInput<Transport> {
  /** Sends the request for a token and answers its body. */
  readonly ask: (signal: AbortSignal) => Promise<Readonly<Record<string, unknown>>>;
  /** Makes the transport whose requests carry `authorization`. */
  readonly transportOf: (authorization: string) => Transport;
}

function tokenOf(answer: Readonly<Record<string, unknown>>): string {
  const { access_token: token, token_type: type } = answer;
  if (typeof token !== "string" || !TOKEN.test(token)) throw notSalesforce();
  if (typeof type !== "string" || type.toLowerCase() !== "bearer") throw notSalesforce();
  return token;
}

/** The sessions of one connection, one after the other. */
export function createSessions<Transport extends { close(): void }>({
  ask,
  transportOf,
}: SessionsInput<Transport>): Sessions<Transport> {
  /** Newest first. */
  let kept: readonly Session<Transport>[] = [];
  const shared = sharedValue(async (signal) => {
    const token = tokenOf(await ask(signal));
    const session = { transport: transportOf(`Bearer ${token}`), secretForms: secretForms([token]) };
    for (const { transport } of kept.slice(MAX_KEPT - 1)) transport.close();
    kept = [session, ...kept.slice(0, MAX_KEPT - 1)];
    return session;
  }, TOKEN_TIMEOUT_MS);
  return {
    ...shared,
    secretForms: () => kept.flatMap((session) => session.secretForms),
    close() {
      shared.close();
      for (const { transport } of kept) transport.close();
    },
  };
}
