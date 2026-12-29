/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SurrealdbErrorKind = Extract<
  ProviderErrorKind,
  | "database"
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

/** What a failure carries beside its kind and its sentence. */
export interface FailureFacts {
  /** Whether the server read a statement and answered this as its error. */
  readonly answered?: boolean;
  /** Whether the statement did not run because another one of its text had failed. */
  readonly follows?: boolean;
  /** Where the fault is in the text that was sent: its line and its column, from 1, the column in characters. */
  readonly at?: { readonly line: number; readonly column: number } | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
}

/** A failure of this package. */
export class SurrealdbError extends Error {
  constructor(
    readonly kind: SurrealdbErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
    /** Where the fault is in the user's own text, from 1. */
    readonly position?: number,
  ) {
    super(message);
    this.name = "SurrealdbError";
  }
}

export function configError(message: string): SurrealdbError {
  return new SurrealdbError("config", message);
}

/** A field of the connection that holds a value of another type than its own. */
export function wrongType(field: string, expected: string): SurrealdbError {
  return configError(`The connection's ${field} must be ${expected}. Nothing was sent.`);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): SurrealdbError {
  return new SurrealdbError("refused-before-send", sentence);
}

/** The failure for an answer SurrealDB does not write. */
export function notSurrealdb(): SurrealdbError {
  return new SurrealdbError("connection", "The answer is not one of SurrealDB. Check Host and Port.", {
    unsettled: true,
  });
}

/** The failure for an answer that ends, or goes on, in a way the protocol has not. */
export function brokenOff(): SurrealdbError {
  return new SurrealdbError("connection", "The answer broke off before its end.", { unsettled: true });
}

/** Whether the server read a statement of the package's and refused it, rather than failed or gave no answer. */
export function isRefusal(error: unknown): error is SurrealdbError {
  return error instanceof SurrealdbError && error.facts.answered === true && /^(?:query|permission)$/.test(error.kind);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SurrealdbError)) return error;
  const { kind, message, position } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(kind === "query" && position !== undefined ? { position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
