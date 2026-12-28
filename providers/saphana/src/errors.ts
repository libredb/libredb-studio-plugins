/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences of the connection.
 * A server's own text enters a sentence in `server-failure.ts` alone, which cleans it first.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
type HanaErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "transaction-lost"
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
export class HanaError extends Error {
  constructor(
    readonly kind: HanaErrorKind,
    message: string,
    readonly facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "HanaError";
  }
}

/** A connection that ended while the package used it. */
export class ConnectionLostError extends HanaError {
  constructor(message = "The server closed the connection before it answered.") {
    super("connection", message);
    this.name = "ConnectionLostError";
  }
}

/** Bytes that are not the protocol's. The connection they came on is not used again. */
export class MalformedError extends HanaError {
  constructor() {
    super("connection", "The server's answer is not SAP HANA's protocol.");
    this.name = "MalformedError";
  }
}

export function configError(message: string): HanaError {
  return new HanaError("config", message);
}

export function connectionError(message: string): HanaError {
  return new HanaError("connection", message);
}

export function authenticationError(message: string, facts?: ErrorFacts): HanaError {
  return new HanaError("authentication", message, facts);
}

export function refusedBeforeSend(message: string): HanaError {
  return new HanaError("refused-before-send", `${message} Nothing was sent.`);
}

export function cancelledError(): HanaError {
  return new HanaError("cancelled", "The statement was cancelled.");
}

/** Why `signal` stopped the work: its time was over, or somebody cancelled it. */
export function stopped(signal: AbortSignal): HanaError {
  const reason: unknown = signal.reason;
  if (reason instanceof HanaError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? new HanaError("timeout", "The server did not answer within the time of the call.")
    : cancelledError();
}

/** The same for a request that `signal` stopped before it was sent. */
export function stoppedUnsent(signal: AbortSignal): HanaError {
  const error = stopped(signal);
  if (error.kind === "timeout") {
    return new HanaError(
      "timeout",
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    );
  }
  return error.kind === "cancelled"
    ? new HanaError("cancelled", "The statement was cancelled before it was sent.")
    : error;
}

/** One answer past its bound. */
export function answerTooLarge(): HanaError {
  return new HanaError("query", "One part of the result is larger than 32 MiB. Select fewer or narrower columns.");
}

export const CONNECTION_ENDED = "This connection was closed.";
export const NO_EGRESS_SERVICE = "This call carries no egress service, so no connection was opened.";
export const CLOSED_AT_START =
  "The server closed the connection. Host and Port may name something other than SAP HANA's SQL port, or a tenant that is starting.";
export const NO_ANSWER = "No answer from the server.";
export const TLS_REQUIRED = "This server takes only TLS connections. Choose an SSL mode under SSL / TLS.";
export const SIGN_IN_FAILED =
  "Sign-in failed. The user or the password is wrong, or the user is locked, deactivated or not allowed to connect: SAP HANA does not say which.";
export const NO_COMMON_METHOD =
  "This server takes neither SCRAMSHA256 nor SCRAMPBKDF2SHA256, the two sign-in methods of this provider.";
export const SERVER_UNPROVEN = "The server did not prove that it knows this password.";
export const PASSWORD_CHANGE_NEEDED =
  "This user has to change the password first. Sign in with SAP's tools, or have an administrator run ALTER USER, and try again.";
export const LOST_WHILE_RUNNING =
  "The connection to the server was lost while the statement ran. It may or may not have taken effect.";
export const LOST_AT_COMMIT =
  "The connection to the server was lost during the commit. It may or may not have taken effect.";
/** Behind the reason a commit has no answer for. */
export const COMMIT_UNKNOWN = "The commit may or may not have taken effect.";
export const READ_ONLY_REFUSED = "This connection is read-only: SAP HANA refused the statement.";
export const SERVER_WITHOUT_TLS =
  "The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use a port of a server that does.";
export const TLS_UNANSWERED =
  "The server did not answer the TLS greeting. It probably does not speak TLS on this port: check Port, or choose SSL mode disable under SSL / TLS.";

export function certificateUntrusted(endpoint: string): HanaError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

export function clientCertificateRefused(endpoint: string): HanaError {
  return connectionError(
    `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS.`,
  );
}

export function handshakeRefused(endpoint: string): HanaError {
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
  if (!(error instanceof HanaError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...error.facts,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
