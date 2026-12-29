/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences of the connection.
 * A server's own text enters a sentence in `server-failure.ts` alone, which cleans it first.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
type RedshiftErrorKind = Extract<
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
  readonly sqlState?: string;
  /** Where the fault stands in the statement as Studio handed it, counted from 1. */
  readonly position?: number;
}

/** A failure of this package. */
export class RedshiftError extends Error {
  constructor(
    readonly kind: RedshiftErrorKind,
    message: string,
    readonly facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "RedshiftError";
  }
}

/** A connection that ended while the package used it. */
export class ConnectionLostError extends RedshiftError {
  constructor(message = "The server closed the connection before it answered.") {
    super("connection", message);
    this.name = "ConnectionLostError";
  }
}

/** Bytes that are not the protocol's. The connection they came on is not used again. */
export class MalformedError extends RedshiftError {
  constructor() {
    super("connection", "The server's answer is not Redshift's protocol. Check Host and Port.");
    this.name = "MalformedError";
  }
}

export function configError(message: string): RedshiftError {
  return new RedshiftError("config", message);
}

export function connectionError(message: string): RedshiftError {
  return new RedshiftError("connection", message);
}

export function authenticationError(message: string, facts?: ErrorFacts): RedshiftError {
  return new RedshiftError("authentication", message, facts);
}

export function refusedBeforeSend(message: string): RedshiftError {
  return new RedshiftError("refused-before-send", `${message} Nothing was sent.`);
}

export function cancelledError(): RedshiftError {
  return new RedshiftError("cancelled", "The statement was cancelled.");
}

/** Why `signal` stopped the work: its time was over, or somebody cancelled it. */
export function stopped(signal: AbortSignal): RedshiftError {
  const reason: unknown = signal.reason;
  if (reason instanceof RedshiftError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? new RedshiftError("timeout", "The server did not answer within the time of the call.")
    : cancelledError();
}

/** The same for a request that `signal` stopped before it was sent. */
export function stoppedUnsent(signal: AbortSignal): RedshiftError {
  const error = stopped(signal);
  if (error.kind === "timeout") {
    return new RedshiftError(
      "timeout",
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    );
  }
  return error.kind === "cancelled"
    ? new RedshiftError("cancelled", "The statement was cancelled before it was sent.")
    : error;
}

/** The same with what is known of the statement behind it. */
export function withWord(error: RedshiftError, word: string): RedshiftError {
  return new RedshiftError(error.kind, `${error.message} ${word}`, error.facts);
}

export function rowTooLarge(): RedshiftError {
  return new RedshiftError("query", "One row of the result is larger than 32 MiB. Select fewer or narrower columns.");
}

export function streamsData(): RedshiftError {
  return new RedshiftError(
    "query",
    "This statement streams data over the connection, which Studio does not support. Use COPY and UNLOAD with Amazon S3.",
  );
}

export const CONNECTION_ENDED = "This connection was closed.";
export const NO_EGRESS_SERVICE = "This call carries no egress service, so no connection was opened.";
export const NO_ANSWER =
  "The server did not answer the first message of the protocol. Check Host and Port, and that this machine may reach the cluster (security group, publicly accessible).";
export const NO_ROUND_TRIP = "The server did not answer within 10 seconds.";
export const CLOSED_AT_START =
  "The server closed the connection before the sign-in was over. Check Host and Port, and whether the server takes only TLS connections (SSL / TLS).";
export const LOST_WHILE_RUNNING = "The server closed the connection before it answered. The statement may have run.";
export const NOT_CONFIRMED = "The server did not confirm that the statement stopped.";
export const ENDED_FIRST = "It had already ended on the server, and its rows were dropped.";
export const SERVER_WITHOUT_TLS = "The server does not offer TLS on this port. Nothing was signed in.";
export const TOKEN_SIGN_IN =
  "This connection's sign-in is set to an identity provider's token, which this provider does not support. Use a database user with a password.";
export const SASL_SIGN_IN = "The server asked for a sign-in this provider does not support (SASL).";

export function unknownSignIn(code: number): RedshiftError {
  return authenticationError(`The server asked for a sign-in this provider does not support (code ${code}).`);
}

export function certificateUntrusted(endpoint: string): RedshiftError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

export function clientCertificateRefused(endpoint: string): RedshiftError {
  return connectionError(
    `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS.`,
  );
}

export function handshakeRefused(endpoint: string): RedshiftError {
  return connectionError(
    `The TLS connection to ${endpoint} failed: the server has no certificate that fits, or it takes only clients with a certificate, which is set under SSL / TLS.`,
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
  if (!(error instanceof RedshiftError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...error.facts,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
