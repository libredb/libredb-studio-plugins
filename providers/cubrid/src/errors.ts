/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences of the connection.
 * A server's own text enters a sentence in `server-failure.ts` alone, which cleans it first.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
type CubridErrorKind = Extract<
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
  /** Where the fault stands in the statement as Studio handed it, counted from 1. */
  readonly position?: number;
  /** Stated where the statement did not run and its kind alone does not say so. */
  readonly outcome?: "not-sent";
}

/** A failure of this package. */
export class CubridError extends Error {
  constructor(
    readonly kind: CubridErrorKind,
    message: string,
    readonly facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "CubridError";
  }
}

/** A connection that ended while the package used it. */
export class ConnectionLostError extends CubridError {
  constructor(message = "The server closed the connection before it answered.") {
    super("connection", message);
    this.name = "ConnectionLostError";
  }
}

/** Bytes that are not the protocol's. The connection they came on is not used again. */
export class MalformedError extends CubridError {
  constructor() {
    super("connection", "The server's answer is not CUBRID's protocol.");
    this.name = "MalformedError";
  }
}

export function configError(message: string): CubridError {
  return new CubridError("config", message);
}

export function connectionError(message: string): CubridError {
  return new CubridError("connection", message);
}

export function refusedBeforeSend(message: string): CubridError {
  return new CubridError("refused-before-send", `${message} Nothing was sent.`);
}

export function cancelledError(): CubridError {
  return new CubridError("cancelled", "The statement was cancelled.");
}

/** Why `signal` stopped the work: its time was over, or somebody cancelled it. */
export function stopped(signal: AbortSignal): CubridError {
  const reason: unknown = signal.reason;
  if (reason instanceof CubridError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? new CubridError("timeout", "The server did not answer within the time of the call.")
    : cancelledError();
}

/** The same for a request that `signal` stopped before it was sent. */
export function stoppedUnsent(signal: AbortSignal): CubridError {
  const error = stopped(signal);
  if (error.kind === "timeout") {
    return new CubridError(
      "timeout",
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    );
  }
  return error.kind === "cancelled"
    ? new CubridError("cancelled", "The statement was cancelled before it was sent.")
    : error;
}

/** One answer past its bound. */
export function answerTooLarge(): CubridError {
  return new CubridError("query", "One row of the result is larger than 32 MiB. Select fewer or narrower columns.");
}

export const CONNECTION_ENDED = "This connection was closed.";
export const NO_EGRESS_SERVICE = "This call carries no egress service, so no connection was opened.";
export const NO_ANSWER =
  "The broker did not answer. All its processes may be busy (MAX_NUM_APPL_SERVER), or Port is not a CUBRID broker.";
export const NOT_A_BROKER = "Port is not a CUBRID broker's port.";
export const OLDER_PROTOCOL = "This broker speaks an older protocol than CUBRID 11.2.";
export const OTHER_SETTINGS =
  "This server is configured with no_backslash_escapes=no or ansi_quotes=no. This provider reads statements with CUBRID's default settings only.";
export const CLOSED_WHILE_OPENING = "The connection was closed before the broker answered.";
export const LOST_WHILE_RUNNING =
  "The connection to the server was lost while the statement ran. It goes on, and it may take effect.";
export const STILL_RUNNING =
  "The statement did not stop within 10 seconds. It may still run on the server, and a change it makes may be kept.";
export const COMMIT_UNANSWERED =
  "The first rows were read, but the server did not say whether it ended the transaction, and the connection is closed. A change the statement made may or may not be kept.";
export const TLS_UNANSWERED =
  "The server did not answer the TLS greeting. It probably does not speak TLS on this port: check Port, or choose SSL mode disable under SSL / TLS.";

/** Why a statement did not run whose connection was gone before that. `loss` says what went with the connection. */
export function neverRan(loss?: CubridError): CubridError {
  return loss === undefined
    ? new CubridError(
        "refused-before-send",
        "The server closed the connection before it ran this statement, so the statement did not run.",
      )
    : new CubridError(loss.kind, `${loss.message} This statement did not run.`, { outcome: "not-sent" });
}

/** The same where no new connection came in the place of the lost one, for the reason `why`. */
export function neverRanAnew(why: CubridError): CubridError {
  const { kind, message } = neverRan();
  return new CubridError(kind, `${message} No new connection took its place: ${why.message}`, why.facts);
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
  if (!(error instanceof CubridError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...error.facts,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
