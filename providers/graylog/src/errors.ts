/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a message of a log.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type GraylogErrorKind = Extract<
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

/** A failure of this package. */
export class GraylogError extends Error {
  constructor(
    readonly kind: GraylogErrorKind,
    message: string,
    /** The HTTP status of the answer it stands for, where that says more than the kind. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "GraylogError";
  }
}

export function configError(message: string): GraylogError {
  return new GraylogError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): GraylogError {
  return new GraylogError("refused-before-send", sentence);
}

/** The failure for an answer Graylog does not write. */
export function notGraylog(): GraylogError {
  return new GraylogError("connection", "The answer is not one of Graylog. Check Host, Port and Path prefix.");
}

/** Whether an answer was larger than it may be, so that fewer messages may fit. */
export function isTooLarge(error: unknown): error is GraylogError {
  return error instanceof GraylogError && error.kind === "byte-budget-refusal";
}

/**
 * Whether the server refused one address or one range of it, as it may for what a sign-in is not allowed. Too many
 * requests are no such refusal, since the same request is answered later.
 */
export function isRefusal(error: unknown): error is GraylogError {
  if (!(error instanceof GraylogError)) return false;
  // A search is refused inside an answer that succeeded, so its refusal has no status.
  const { kind, status = 0 } = error;
  return kind === "query" || (status >= 400 && status < 500 && status !== 429);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof GraylogError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
