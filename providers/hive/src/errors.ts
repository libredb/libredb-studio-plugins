/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences of the connection.
 * A server's own text enters a sentence in `server-failure.ts` alone, which cleans it first.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
type HiveErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "pool-exhausted"
  | "query"
  | "refused-before-send"
  | "timeout"
  | "cancelled"
>;

/** What the server said of a failure beside its words. */
export interface ErrorFacts {
  readonly engineCode?: string;
  readonly sqlState?: string;
  /** Where the fault stands in the statement as Studio handed it, counted from 1. */
  readonly position?: number;
}

/** A failure of this package. */
export class HiveError extends Error {
  constructor(
    readonly kind: HiveErrorKind,
    message: string,
    readonly facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "HiveError";
  }
}

/** A call that was stopped while it waited for the calls before it or for its socket, so nothing of it was sent. */
export class UnsentError extends HiveError {
  constructor({ kind, message, facts }: HiveError) {
    super(kind, message, facts);
    this.name = "UnsentError";
  }
}

/** The server no longer knows the session a call named. */
export class SessionGoneError extends HiveError {
  constructor() {
    super(
      "connection",
      "The server ended this session, after a rest or a restart. Run the statement again; USE and SET of the old session are gone.",
    );
    this.name = "SessionGoneError";
  }
}

/** A connection that ended while the package used it. */
export class ConnectionLostError extends HiveError {
  constructor() {
    super("connection", "The server closed the connection before it answered.");
    this.name = "ConnectionLostError";
  }
}

/** Bytes that are not the protocol's. The transport they came from is not used again. */
export class MalformedError extends HiveError {
  constructor() {
    super("connection", "The server's answer is not HiveServer2's protocol.");
    this.name = "MalformedError";
  }
}

export function configError(message: string): HiveError {
  return new HiveError("config", message);
}

export function connectionError(message: string): HiveError {
  return new HiveError("connection", message);
}

export function refusedBeforeSend(message: string): HiveError {
  return new HiveError("refused-before-send", `${message} Nothing was sent.`);
}

export function cancelledError(): HiveError {
  return new HiveError("cancelled", "The statement was cancelled.");
}

function timedOut(): HiveError {
  return new HiveError("timeout", "The server did not answer within the time of the call.");
}

/** Why `signal` stopped the work: its time was over, or somebody cancelled it. */
export function stopped(signal: AbortSignal): HiveError {
  const reason: unknown = signal.reason;
  if (reason instanceof HiveError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError" ? timedOut() : cancelledError();
}

/** One message past its bound. */
export function messageTooLarge(): HiveError {
  return new HiveError("query", "One part of the result is larger than 32 MiB. Select fewer or narrower columns.");
}

export const CONNECTION_ENDED = "This connection was closed.";
export const NO_EGRESS_SERVICE = "This call carries no egress service, so no connection was opened.";
export const LOGIN_REFUSED = "The server refused the user or the password.";
export const LOGIN_CLOSED =
  "The server closed the connection during login. Impala does this for a wrong user or password; a server that takes no login (NOSASL) or expects TLS does it too: check User, Password, Authentication and SSL / TLS.";
export const LOGIN_UNANSWERED =
  "The server did not answer the login. It probably takes none: choose None (NOSASL), Impala's default. If this is the server's HTTP port, choose HTTP as Transport.";
export const LOGIN_EXPECTED =
  "The server did not answer. It probably expects a login: choose User and password. If this is the server's HTTP port, choose HTTP as Transport.";
export const HTTP_LOGIN_EXPECTED = "The server expects a login: choose User and password.";
export const KERBEROS_ONLY =
  "This server does not take a user and a password. It is probably set to Kerberos, which this provider does not support.";
export const PORT_SPEAKS_HTTP = "This port speaks HTTP: choose HTTP as Transport, or use the server's binary port.";
export const SERVER_EXPECTS_TLS = "The server expects TLS: choose an SSL mode under SSL / TLS.";
export const SERVER_WITHOUT_TLS =
  "The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use the server's TLS port.";
export const TLS_UNANSWERED =
  "The server did not answer the TLS greeting. It probably does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use the server's TLS port.";
export const NO_THRIFT_ENDPOINT = "The server has no Thrift endpoint at this path. HTTP Path is usually cliservice.";
export const REDIRECTED =
  "The server answered with a redirect, which Studio does not follow: set Host, Port and HTTP Path to the server itself.";

export function certificateUntrusted(endpoint: string): HiveError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

export function clientCertificateRefused(endpoint: string): HiveError {
  return connectionError(
    `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS.`,
  );
}

/** The refusals the call's egress service raised or handed a socket, which leave the package as the very object. */
const EGRESS_REFUSALS = new WeakSet<Error>();

export function recordEgressRefusal(error: Error): void {
  EGRESS_REFUSALS.add(error);
}

export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && EGRESS_REFUSALS.has(error);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof HiveError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...error.facts,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
