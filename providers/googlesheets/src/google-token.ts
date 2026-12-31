/**
 * Google's access token with no Google SDK: node:crypto signs the service account's assertion, which asks for the
 * read-only scope and never for another user (`sub`). One cached token for each connection (refresh.ts), renewed 60
 * seconds before it ends by one request for all who wait. The token lives in the session's memory alone.
 */
import { sign } from "node:crypto";
import type { ServiceAccountKey } from "./google-credentials";
import { SCOPE, TOKEN_URL } from "./operations";
import { createRefreshingValue, type RefreshingValue } from "./refresh";
import { notGoogle } from "./refusals";

const RENEWED_EARLY_MS = 60_000;
const TIMEOUT_MS = 30_000;
/** Google's own lifetime of an assertion, and the most of a token's that is believed. */
const HOUR_S = 3_600;
const DAY_S = 86_400;
/** What an authorization header takes behind "Bearer ". */
const TOKEN = /^[\x21-\x7e]{1,8000}$/;

const segment = (value: object): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** The signed assertion of the JWT bearer grant. */
export function assertionOf({ clientEmail, keyId, key }: ServiceAccountKey, now: number): string {
  const iat = Math.floor(now / 1_000);
  const header = segment({ alg: "RS256", typ: "JWT", ...(keyId === undefined ? {} : { kid: keyId }) });
  const claims = segment({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + HOUR_S });
  const signed = `${header}.${claims}`;
  return `${signed}.${sign("sha256", Buffer.from(signed, "utf8"), key).toString("base64url")}`;
}

/** The token and its lifetime, of an answer that has both. */
export function readTokenAnswer(body: unknown): { readonly token: string; readonly seconds: number } {
  const { access_token, expires_in, token_type } = (body ?? {}) as Record<string, unknown>;
  const lives = typeof expires_in === "number" && expires_in > 0 && expires_in <= DAY_S;
  if (typeof access_token !== "string" || !TOKEN.test(access_token) || token_type !== "Bearer" || !lives) {
    throw notGoogle();
  }
  return { token: access_token, seconds: expires_in };
}

export interface TokensInput {
  readonly key: ServiceAccountKey;
  /** Sends the assertion and answers the body of Google's answer. */
  ask(assertion: string, signal: AbortSignal): Promise<unknown>;
  now(): number;
}

export function createTokens({ key, ask, now }: TokensInput): RefreshingValue<string> {
  return createRefreshingValue({
    earlyMs: RENEWED_EARLY_MS,
    timeoutMs: TIMEOUT_MS,
    now,
    async refresh(signal) {
      const { token, seconds } = readTokenAnswer(await ask(assertionOf(key, now()), signal));
      return { value: token, expiresAt: now() + seconds * 1_000 };
    },
  });
}
