/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. A text of the server's enters a sentence in `refusals.ts` alone, which cleans it first, and a text the user
 * typed only where the raising module says how it is shown.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type IgniteErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "query"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** A failure of this package. */
export class IgniteError extends Error {
  constructor(
    readonly kind: IgniteErrorKind,
    message: string,
    /** The server's code, where an answer of the server is the failure. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "IgniteError";
  }
}

/** What a refusal of the server means to a stop. */
export type StopWord = "killed" | "not-stoppable";

/** The server's own answer to a request, which it did not carry out to its end. */
export class AnswerError extends IgniteError {
  constructor(
    kind: IgniteErrorKind,
    message: string,
    code: string,
    readonly stopWord?: StopWord,
    /** Whether the server refused it before it began, so that nothing of it was done. */
    readonly unbegun = false,
  ) {
    super(kind, message, code);
    this.name = "AnswerError";
  }
}

/** A connection that ended with no word of the server's, whatever was being waited for. */
export class ConnectionLostError extends IgniteError {
  constructor(
    /** The runtime's code of what ended it, where it stated one. */
    readonly cause?: string,
  ) {
    super("connection", "The connection broke off before the server answered.");
    this.name = "ConnectionLostError";
  }
}

export function configError(message: string): IgniteError {
  return new IgniteError("config", message);
}

export function connectionError(message: string): IgniteError {
  return new IgniteError("connection", message);
}

/** A statement refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): IgniteError {
  return new IgniteError("refused-before-send", sentence);
}

const MAY_HAVE_RUN =
  "The statement may have been carried out, in part or whole. Look at the data before you run it again.";

/** A statement of a connection that writes, sent and ended without an answer that settles it. */
export function unsettled({ kind, message }: IgniteError): IgniteError {
  return new IgniteError(kind, `${message} ${MAY_HAVE_RUN}`);
}

/** A message that is not the protocol's, or not the answer to what was asked. */
export function unreadable(): IgniteError {
  return connectionError("Ignite sent a message this package cannot read.");
}

const CALL_OVER = "The server did not answer within the time of the call.";

export function callOver(): IgniteError {
  return new IgniteError("timeout", CALL_OVER);
}

/** Why `signal` stopped a call: its time was over, or somebody ended it. */
export function stopped(signal: AbortSignal): IgniteError {
  const reason: unknown = signal.reason;
  if (reason instanceof IgniteError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? callOver()
    : new IgniteError("cancelled", "The call was cancelled.");
}

export const NOT_IGNITE = "The answer is not one of Apache Ignite. Check Host and Port.";
export const SESSION_CLOSED = "This connection was closed.";
export const UNANSWERED = "The server did not answer in time. Check Host and Port.";
export const CLOSED_UNANSWERED =
  "The server closed the connection without an answer. Reasons can be a port of Apache Ignite 3, which this package does not support, TLS on only one side, or a client certificate the server asks for.";
export const SERVER_WITHOUT_TLS =
  "The server did not answer in TLS. Under SSL / TLS choose the mode disable, or fill in a client certificate where the server asks for one. Or check the port: thin clients use 10800 unless configured otherwise, and a port of Apache Ignite 3 is not supported.";

export function certificateUntrusted(endpoint: string): IgniteError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

export function clientCertificateRefused(endpoint: string): IgniteError {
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
  if (!(error instanceof IgniteError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.code === undefined ? {} : { engineCode: error.code }),
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
