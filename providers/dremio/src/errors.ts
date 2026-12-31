/**
 * The package's failures, each carrying the contract kind Studio answers it as. No sentence repeats a text the user
 * typed or the server sent unless the raising module says how it was checked, since either may hold a credential.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type DremioErrorKind = Extract<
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
  /** The HTTP status of the refusal, where an answer of the server is one. */
  readonly status?: number;
  /** The server may have done what the request asked for: it gave no answer that settles it. */
  readonly unsettled?: boolean;
  /** The same read may be answered when it is sent again: a lost connection, a time that ran out, a server fault. */
  readonly passing?: boolean;
  /** The server gave a reason in the member Dremio writes one in, so the answer is its own. */
  readonly inItsWords?: boolean;
  /** Where the server places a fault in the statement, counted from 1 in UTF-16 code units. */
  readonly position?: number;
}

/** A failure of this package. */
export class DremioError extends Error {
  constructor(
    readonly kind: DremioErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "DremioError";
  }
}

export function configError(message: string): DremioError {
  return new DremioError("config", message);
}

/** A statement or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): DremioError {
  return new DremioError("refused-before-send", sentence);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` refuses what the user may do, or the sign-in itself. */
export function isRefusal(error: unknown): boolean {
  return error instanceof DremioError && (error.kind === "permission" || error.kind === "authentication");
}

/** Whether the read `error` ended may be answered when it is sent again. */
export function isPassing(error: unknown): error is DremioError {
  return error instanceof DremioError && error.facts.passing === true;
}

/** Whether Dremio shows this user nothing at the place that was asked for. */
export function isNotShown(error: unknown): boolean {
  if (!(error instanceof DremioError)) return false;
  return error.facts.status === 403 || error.facts.status === 404;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof DremioError)) return error;
  const { kind, message, facts } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(kind === "query" && facts.position !== undefined ? { position: facts.position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
