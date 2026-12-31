/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a word of the editor's text or a text of the server: the first may be a value, and the
 * second repeats names.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type HBaseErrorKind = Extract<
  ProviderErrorKind,
  | "database"
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "query"
  | "offset-unsupported"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** What is known of a write that did not succeed: it was not carried out, or it may have been. */
export type Fate = "not-written" | "unknown";

export const MAY_HAVE_RUN =
  "The write may have been carried out, also some time later: read the row before you send it again.";
const NOTHING_WRITTEN = "Nothing was written.";

/** A failure of this package. */
export class HBaseError extends Error {
  constructor(
    readonly kind: HBaseErrorKind,
    message: string,
    /** Of a write alone. */
    readonly fate?: Fate,
    /** The HTTP status, where an answer of the server is the failure. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "HBaseError";
  }
}

/** The failure of a call whose answers are larger than they may be together. */
export class TotalReached extends HBaseError {
  constructor(message: string) {
    super("byte-budget-refusal", message);
  }
}

export function configError(message: string): HBaseError {
  return new HBaseError("config", message);
}

/** A command or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): HBaseError {
  return new HBaseError("refused-before-send", sentence);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(kind: HBaseErrorKind, message: string, writes: boolean, status?: number): HBaseError {
  return writes
    ? new HBaseError(kind, `${message} ${MAY_HAVE_RUN}`, "unknown", status)
    : new HBaseError(kind, message, undefined, status);
}

/** The failure of a request after which nothing was written. */
export function unwritten(kind: HBaseErrorKind, message: string, writes: boolean, status?: number): HBaseError {
  return writes
    ? new HBaseError(kind, `${message} ${NOTHING_WRITTEN}`, "not-written", status)
    : new HBaseError(kind, message, undefined, status);
}

/** The failure for an answer HBase does not write. */
export function notHBase(writes = false): HBaseError {
  return unsettled("connection", "The server's answer is not one of HBase. Check Host, Port and Path prefix.", writes);
}

/** Whether `error` says that one answer was larger than it may be. */
export function isTooLarge(error: unknown): error is HBaseError {
  return error instanceof HBaseError && error.kind === "byte-budget-refusal" && !(error instanceof TotalReached);
}

/** Whether `error` is the server's answer to the one request that was asked, and not about the connection. */
export function isOfOneAnswer(error: unknown): error is HBaseError {
  return isTooLarge(error) || (error instanceof HBaseError && error.status !== undefined && error.status !== 401);
}

/** Whether `error` is an answer of the server with this HTTP status. */
export function hasStatus(error: unknown, status: number): error is HBaseError {
  return error instanceof HBaseError && error.status === status;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof HBaseError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
