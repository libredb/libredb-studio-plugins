/**
 * Google's access tokens with no Google SDK: node:crypto signs the service account's assertion, and the token request
 * is one form POST to Google's fixed address over TLS, dialled through the call's socket egress service.
 *
 * One cached token for each connection (./refresh.ts): renewed 60 seconds before it ends, by one request for all who
 * wait. A failed request caches nothing. No error carries a token, an assertion, a key, a refresh token or a client
 * secret: what Google says of a refusal passes `Secrets.clean`, which knows them all.
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import {
  createTextTransport,
  httpOrigin,
  type LookupSource,
  type TextTransport,
  type TextTransportOptions,
} from "@libredb/provider-sdk/net";
import { asSentence, configError, SpannerError } from "./errors";
import { GOOGLE_TOKEN_URL, type GoogleCredentials } from "./google-credentials";
import { createRefreshingValue, type Expiring, type RefreshRun } from "./refresh";
import type { Secrets } from "./secrets";
import { SPANNER_FAILURES } from "./transport-failures";

export interface TokenSource {
  token(signal: AbortSignal): Promise<string>;
  /** Drops `token`, which Spanner refused, and says whether another can be made of the credential. */
  forget(token: string): boolean;
  close(): void;
}

export interface TokenSourceInput {
  readonly credentials: GoogleCredentials;
  readonly lookup: LookupSource;
  readonly secrets: Secrets;
  /** The transport's factory and the clock, which a test replaces. */
  readonly createTransport?: (options: TextTransportOptions) => TextTransport;
  readonly now?: () => number;
}

/** The scopes Spanner's two services name for data and for the schema, in one request. */
export const SCOPES = "https://www.googleapis.com/auth/spanner.data https://www.googleapis.com/auth/spanner.admin";
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const RENEWED_EARLY_MS = 60_000;
/** Google's own lifetime of an assertion and, where an answer names none, of a token. */
const HOUR_S = 3600;
const MAX_ANSWER_BYTES = 65_536;
const MAX_REASON = 300;

const REFUSED =
  "Google refused this credential. The key may be deleted or disabled, or the clock of this server may be wrong.";
const KEY_UNREADABLE =
  "The private_key of the service account key could not be read as an RSA key of 2048 bits or more. Nothing was sent.";
const CLOSED = "The connection was closed.";

/** The service account's key as RS256 takes it. No refusal carries the key or the runtime's message. */
function signingKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
  } catch {
    throw configError(KEY_UNREADABLE);
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < 2048) throw configError(KEY_UNREADABLE);
  return key;
}

const segment = (value: object): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** The signed assertion of the JWT bearer grant. */
function assertionOf(credentials: Extract<GoogleCredentials, { type: "service_account" }>, now: number): string {
  const { clientEmail, privateKey, privateKeyId } = credentials;
  const issued = Math.floor(now / 1000);
  const header = segment({ alg: "RS256", typ: "JWT", ...(privateKeyId === undefined ? {} : { kid: privateKeyId }) });
  const claims = segment({
    scope: SCOPES,
    iss: clientEmail,
    aud: GOOGLE_TOKEN_URL,
    iat: issued,
    exp: issued + HOUR_S,
  });
  const signed = `${header}.${claims}`;
  return `${signed}.${sign("sha256", Buffer.from(signed, "utf8"), signingKey(privateKey)).toString("base64url")}`;
}

function bodyOf(text: string): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What Google says of a refusal, or nothing where it says nothing. */
function reasonOf(body: Readonly<Record<string, unknown>>, secrets: Secrets): string {
  const said = [body.error_description, body.error].find((text) => typeof text === "string" && text !== "");
  return typeof said === "string" ? ` ${asSentence(secrets.clean(said).slice(0, MAX_REASON))}` : "";
}

function failureOf(status: number, body: Readonly<Record<string, unknown>>, secrets: Secrets): SpannerError {
  const reason = reasonOf(body, secrets);
  if (status === 400 || status === 401 || status === 403) {
    return new SpannerError("authentication", `${REFUSED}${reason}`);
  }
  return new SpannerError("connection", `Google's sign-in address answered with status ${status}.${reason}`);
}

export function createTokenSource(input: TokenSourceInput): TokenSource {
  const { credentials, lookup, secrets, createTransport = createTextTransport, now = Date.now } = input;
  if (credentials.type === "access_token") {
    const { token } = credentials;
    return { token: () => Promise.resolve(token), forget: () => false, close: () => undefined };
  }
  let transport: TextTransport | undefined;
  const transportOnce = (): TextTransport => {
    const origin = httpOrigin("https", new URL(GOOGLE_TOKEN_URL).hostname, 443, configError);
    transport ??= createTransport({
      origin,
      tls: { rejectUnauthorized: true, identity: origin.host },
      maxSockets: 1,
      lookup,
      failures: SPANNER_FAILURES,
      headers: {},
      refusesUpgrade: true,
    });
    return transport;
  };
  const form = (): Record<string, string> => {
    if (credentials.type === "authorized_user") {
      // No scope: the user's consent fixed it.
      const { clientId, clientSecret, refreshToken } = credentials;
      return {
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      };
    }
    const assertion = assertionOf(credentials, now());
    secrets.add(assertion);
    return { grant_type: JWT_BEARER, assertion };
  };
  const refresh = async (run: RefreshRun): Promise<Expiring<string>> => {
    run.throwIfClosed();
    const { status, text } = await transportOnce().request({
      method: "POST",
      url: GOOGLE_TOKEN_URL,
      form: form(),
      signal: run.signal,
      maxResponseBytes: MAX_ANSWER_BYTES,
    });
    const body = bodyOf(text);
    const token = body.access_token;
    if (status !== 200) throw failureOf(status, body, secrets);
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,16384}$/.test(token)) {
      throw new SpannerError("connection", "Google's sign-in address answered without a token.");
    }
    secrets.add(token);
    const seconds = body.expires_in;
    const lives = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : HOUR_S;
    return { value: token, expiresAt: now() + lives * 1000 };
  };
  const cached = createRefreshingValue({
    refresh,
    earlyMs: RENEWED_EARLY_MS,
    now,
    timeoutSignal: (ms) => AbortSignal.timeout(ms),
    sentences: { closed: CLOSED },
  });
  return {
    token: (signal) => cached.get(signal),
    forget(token) {
      cached.forget(token);
      return true;
    },
    close() {
      cached.close();
      transport?.close();
    },
  };
}
