/**
 * The access token of an Entra application: asked for with the client secret at the account's own cloud, held in memory
 * alone, and asked for again before it is over. Callers that wait at once share one request, which runs on its own time
 * and ends with the connection, so nobody's cancel fails the others. A request that failed leaves nothing behind.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { isObject } from "./answer";
import { type Application, type ServiceAddress, TOKEN_MAX } from "./connection-options";
import { AzureError, type AzureErrorKind, CANCELLED, CLOSED, configError } from "./errors";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

const ASK_TIMEOUT_MS = 30_000;
const ANSWER_MAX = 65_536;
const SCOPE = "https://storage.azure.com/.default";
/** A token is renewed when less than this of it is left, or less than half of one that lives shorter. */
const RENEW_BEFORE_MS = 300_000;
const LIFE_MIN_S = 60;
const LIFE_MAX_S = 86_400;

const NOT_ENTRA = "The answer to the sign-in is not one of Microsoft Entra ID.";
const TOO_LATE = `Microsoft Entra ID did not answer within ${ASK_TIMEOUT_MS / 1_000} seconds.`;

/** What the numbers of Entra's refusals mean to the one who made the connection. */
const KNOWN: Readonly<Record<string, string>> = Object.freeze({
  "7000215": "Entra refused the client secret. Enter the secret's value and not its ID.",
  "7000222": "The client secret has ended. Make a new one.",
  "700016": "Entra does not know this Client ID in this directory.",
  "90002": "Entra does not know this Tenant ID.",
  "900023": "Entra does not know this Tenant ID.",
});

export interface Tokens {
  /** A token that is good for a while yet; the caller's own signal ends this caller's wait alone. */
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of `token`, which the service no longer takes. */
  drop(token: string): void;
  close(): void;
}

/** Where the tokens are asked for. */
export interface Entra {
  ask(form: Readonly<Record<string, string>>, signal: AbortSignal): Promise<{ status: number; text: string }>;
  close(): void;
}

/** The address the secret is sent to, whose certificate is checked whatever the connection's SSL mode is. */
export const entraAt = (authority: string): ServiceAddress => ({
  origin: { scheme: "https", host: authority, port: 443 },
  tls: { rejectUnauthorized: true, identity: authority },
});

/** Microsoft Entra ID at the application's cloud, `at` standing in for that address in a test. */
export function entraOf(
  { authority, tenantId }: Application,
  egress: SocketEgress,
  at: ServiceAddress = entraAt(authority),
): Entra {
  const transport = createTextTransport({
    ...at,
    maxSockets: 1,
    headers: { "user-agent": "LibreDB-Studio", accept: "application/json" },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
  });
  const url = endpointUrl(at.origin, `/${tenantId}/oauth2/v2.0/token`, configError);
  return {
    ask: (form, signal) => transport.request({ method: "POST", url, form, signal, maxResponseBytes: ANSWER_MAX }),
    close: () => transport.close(),
  };
}

interface Issued {
  readonly token: string;
  readonly lifeMs: number;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The token an answer hands out. */
function issuedIn(text: string): Issued {
  const answer = parsed(text);
  const { token_type: type, access_token: token, expires_in: life } = isObject(answer) ? answer : {};
  const isBearer = typeof type === "string" && type.toLowerCase() === "bearer";
  const isToken = typeof token === "string" && token.length <= TOKEN_MAX && /^[\x21-\x7e]+$/.test(token);
  const isLife = Number.isInteger(life) && (life as number) >= LIFE_MIN_S && (life as number) <= LIFE_MAX_S;
  if (!isBearer || !isToken || !isLife) throw new AzureError("connection", NOT_ENTRA);
  return { token, lifeMs: (life as number) * 1_000 };
}

/** The failure for a refusal: its number alone is read, since its text repeats the names of the request. */
function refusedBy(status: number, text: string): AzureError {
  const answer = parsed(text);
  const description = isObject(answer) ? answer.error_description : undefined;
  const number = typeof description === "string" ? /^AADSTS([0-9]{1,12})\b/.exec(description)?.[1] : undefined;
  if (number !== undefined) {
    const known = Object.hasOwn(KNOWN, number) ? KNOWN[number] : undefined;
    return new AzureError("authentication", known ?? `Entra refused the sign-in (AADSTS${number}).`, status);
  }
  if (status === 429 || status >= 500) {
    return new AzureError("connection", `Microsoft Entra ID answered HTTP ${status}. Try again in a moment.`, status);
  }
  return new AzureError("connection", NOT_ENTRA);
}

function wordedFailure(error: unknown, authority: string): unknown {
  if (!(error instanceof TransportFailure)) return error;
  const as = (kind: AzureErrorKind, sentence: string) => new AzureError(kind, sentence);
  if (error.failureKind === "timeout") return as("timeout", TOO_LATE);
  if (error.failureKind === "aborted") return as("connection", CLOSED);
  if (error.failureKind === "too-large") return as("connection", NOT_ENTRA);
  return as(
    "connection",
    `${error.message}. The application's token is asked for at ${authority}: check that this machine reaches it.`,
  );
}

/** `work`, or this caller's own end, whichever comes first. */
function untilEnded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const end = (): void => {
      const { reason } = signal;
      const isLate = reason instanceof DOMException && reason.name === "TimeoutError";
      reject(new TransportFailure(isLate ? "timeout" : "aborted", CANCELLED));
    };
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", end));
  });
}

export function createTokens(
  application: Application,
  entra: Entra,
  /** The machine's monotonic clock, in milliseconds. */
  now: () => number = () => performance.now(),
): Tokens {
  const { authority, clientId, secret } = application;
  const closer = new AbortController();
  let held: { readonly token: string; readonly renewAt: number } | undefined;
  let asked: Promise<string> | undefined;

  const ask = async (): Promise<string> => {
    const began = now();
    try {
      const { status, text } = await entra.ask(
        { client_id: clientId, scope: SCOPE, client_secret: secret, grant_type: "client_credentials" },
        AbortSignal.any([closer.signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]),
      );
      if (status !== 200) throw refusedBy(status, text);
      const { token, lifeMs } = issuedIn(text);
      held = { token, renewAt: began + lifeMs - Math.min(RENEW_BEFORE_MS, lifeMs / 2) };
      return token;
    } catch (error) {
      throw wordedFailure(error, authority);
    } finally {
      asked = undefined;
    }
  };

  return {
    get(signal) {
      if (closer.signal.aborted) return Promise.reject(new AzureError("connection", CLOSED));
      if (held !== undefined && now() < held.renewAt) return Promise.resolve(held.token);
      asked ??= ask();
      return untilEnded(asked, signal);
    },
    drop(token) {
      if (held?.token === token) held = undefined;
    },
    close() {
      closer.abort();
      held = undefined;
      entra.close();
    },
  };
}
