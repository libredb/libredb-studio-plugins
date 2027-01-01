/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a line of a log.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type VictoriaLogsErrorKind = Extract<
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

/** What an answer of the server says beside its words. */
export interface RefusalFacts {
  /** The HTTP status of the refusal. */
  readonly status?: number;
  /** Set where the server had too little memory for the query, so that fewer lines may pass. */
  readonly outOfMemory?: true;
  /** Set where the server does not know the address, as one that is older than it. */
  readonly unknownPath?: true;
  /** Set where a part of the storage does not answer, which a query may allow. */
  readonly storageGone?: true;
}

/** A failure of this package. */
export class VictoriaLogsError extends Error {
  constructor(
    readonly kind: VictoriaLogsErrorKind,
    message: string,
    readonly facts: RefusalFacts = {},
  ) {
    super(message);
    this.name = "VictoriaLogsError";
  }
}

export function configError(message: string): VictoriaLogsError {
  return new VictoriaLogsError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): VictoriaLogsError {
  return new VictoriaLogsError("refused-before-send", sentence);
}

/** The failure for an answer the server does not write. */
export function notVictoriaLogs(): VictoriaLogsError {
  return new VictoriaLogsError(
    "connection",
    "The answer is not one of VictoriaLogs. Check Host, Port and Path prefix.",
  );
}

/** Whether an answer was larger than it may be here, or than the server has memory for, so that fewer lines may fit. */
export function isTooLarge(error: unknown): error is VictoriaLogsError {
  return (
    error instanceof VictoriaLogsError && (error.kind === "byte-budget-refusal" || error.facts.outOfMemory === true)
  );
}

/**
 * Whether the server refused one address or one range of it, as a gateway may refuse all but the reading of lines. Too
 * many requests are no such refusal, since the same request is answered later.
 */
export function isRefusal(error: unknown): error is VictoriaLogsError {
  if (!(error instanceof VictoriaLogsError)) return false;
  const { status = 0 } = error.facts;
  return status >= 400 && status < 500 && status !== 429;
}

/** Whether `error` says that a part of the storage does not answer. */
export const isStorageGone = (error: unknown): boolean =>
  error instanceof VictoriaLogsError && error.facts.storageGone === true;

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof VictoriaLogsError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
