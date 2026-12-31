/**
 * The package's failures, each carrying the contract kind Studio answers it as. No sentence repeats a text the user
 * typed or the server sent unless the raising module says how it was checked, since either may hold a credential.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SpannerErrorKind = Extract<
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

/** A place in a statement as Spanner writes one: a line and a column in it, both counted from 1. */
export interface Place {
  readonly line: number;
  readonly column: number;
}

/** What a failure says beside its kind and its sentence. */
export interface FailureFacts {
  /** The gRPC status the call ended with; absent for a failure of the package's own. */
  readonly code?: number;
  /** Where the server places the fault, before it is counted out in the statement that was typed. */
  readonly place?: Place;
  /** The same place in the typed statement, counted from 1 in UTF-16 code units. */
  readonly position?: number;
  /** PostgreSQL's code of the fault. */
  readonly sqlState?: string;
  /** The server says that it does not know the session. */
  readonly sessionGone?: true;
  /** How long the server asks to wait before an aborted transaction is sent again, in milliseconds. */
  readonly retryAfterMs?: number;
}

/** A failure of this package. */
export class SpannerError extends Error {
  constructor(
    readonly kind: SpannerErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "SpannerError";
  }
}

export function configError(message: string): SpannerError {
  return new SpannerError("config", message);
}

/** A statement or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): SpannerError {
  return new SpannerError("refused-before-send", sentence);
}

const unsent = new WeakSet<object>();

/** Notes that the call that failed with `error` never left, and answers the error. */
export function asUnsent<T>(error: T): T {
  if (typeof error === "object" && error !== null) unsent.add(error);
  return error;
}

/** Whether the call that failed with `error` is known never to have left. */
export function wasUnsent(error: unknown): boolean {
  return typeof error === "object" && error !== null && unsent.has(error);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SpannerError)) return error;
  const { position, sqlState } = error.facts;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(error.kind === "query" && position !== undefined ? { position } : {}),
    ...(error.kind === "query" && sqlState !== undefined ? { sqlState } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
