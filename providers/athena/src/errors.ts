/**
 * The package's failures, each carrying the contract kind Studio answers it as. No sentence repeats a text the user
 * typed or the server sent unless the raising module says how it was checked, since either may hold a credential.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type AthenaErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "pool-exhausted"
  | "query"
  | "offset-unsupported"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** What a failure says beside its kind and its sentence. */
export interface FailureFacts {
  /** The server's own name of the refusal, as a sentence may quote it. */
  readonly code?: string;
  /** The server may have done what the request asked for: it gave no answer that settles it. */
  readonly unsettled?: boolean;
  /** The same request may be answered when it is sent again: a lost connection, a time that ran out, a server fault. */
  readonly passing?: boolean;
  /** Where the server places a fault in the statement, counted from 1 in UTF-16 code units. */
  readonly position?: number;
}

/** A failure of this package. */
export class AthenaError extends Error {
  constructor(
    readonly kind: AthenaErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "AthenaError";
  }
}

export function configError(message: string): AthenaError {
  return new AthenaError("config", message);
}

/** A statement or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): AthenaError {
  return new AthenaError("refused-before-send", sentence);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of a key's permission. */
export function isPermissionRefusal(error: unknown): error is AthenaError {
  return error instanceof AthenaError && error.kind === "permission";
}

/** Whether the request `error` ended may be answered when it is sent again. */
export function isPassing(error: unknown): error is AthenaError {
  return error instanceof AthenaError && error.facts.passing === true;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof AthenaError)) return error;
  const { position } = error.facts;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(error.kind === "query" && position !== undefined ? { position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
