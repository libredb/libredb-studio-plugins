/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold a secret.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type IcebergErrorKind = Extract<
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

/** What a failure is known by beside its sentence. */
export interface Facts {
  /** The status of the answer it was made of. */
  readonly status?: number;
  /** The type the protocol's error stated. */
  readonly type?: string;
  /** Whether a sign-in was refused for its client ID or its secret. */
  readonly isWrongSecret?: boolean;
}

/** A failure of this package. */
export class IcebergError extends Error {
  constructor(
    readonly kind: IcebergErrorKind,
    message: string,
    readonly facts: Facts = {},
  ) {
    super(message);
    this.name = "IcebergError";
  }
}

/** The failure of a call whose answers are larger than they may be together. */
export class TotalReached extends IcebergError {
  constructor(message: string) {
    super("byte-budget-refusal", message);
  }
}

export function configError(message: string): IcebergError {
  return new IcebergError("config", message);
}

/** A command or a path refused before anything is sent; `sentence` says why, without its end. */
export function refusedBeforeSend(sentence: string): IcebergError {
  return new IcebergError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an answer that no Iceberg REST catalog writes. */
export function notIceberg(facts: Facts = {}): IcebergError {
  const sentence = "The answer is not one of an Iceberg REST catalog. Check Host, Port and Path prefix.";
  return new IcebergError("connection", sentence, facts);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` says that one answer was larger than it may be. */
export function isTooLarge(error: unknown): error is IcebergError {
  return error instanceof IcebergError && error.kind === "byte-budget-refusal" && !(error instanceof TotalReached);
}

/**
 * Whether the catalog refused this one thing: it may not be read, it is not there, its name is not taken, or the catalog
 * fails on it with a word of the protocol. What else a call asks for stands beside it.
 */
export function isOfOneAnswer(error: unknown): error is IcebergError {
  if (!(error instanceof IcebergError)) return false;
  const {
    kind,
    facts: { status, type },
  } = error;
  if (isTooLarge(error) || status === 403 || status === 404) return true;
  return (status === 400 && kind === "query") || (status === 500 && type !== undefined);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof IcebergError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
