/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold a credential or a key value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type DynamodbErrorKind = Extract<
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

const MAY_HAVE_RUN = "The write may have been carried out. Read the item before you send it again.";

/** A failure of this package. */
export class DynamodbError extends Error {
  constructor(
    readonly kind: DynamodbErrorKind,
    message: string,
    /** The server's own name of the refusal, where an answer of the API named one, as a sentence may quote it. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "DynamodbError";
  }
}

export function configError(message: string): DynamodbError {
  return new DynamodbError("config", message);
}

/** A statement or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): DynamodbError {
  return new DynamodbError("refused-before-send", sentence);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(kind: DynamodbErrorKind, message: string, writes: boolean, code?: string): DynamodbError {
  return new DynamodbError(kind, writes ? `${asSentence(message)} ${MAY_HAVE_RUN}` : message, code);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of a key's permission. */
export function isPermissionRefusal(error: unknown): error is DynamodbError {
  return error instanceof DynamodbError && error.kind === "permission";
}

/** Whether `error` is the server's answer to an operation it does not have. */
export function isUnknownOperation(error: unknown): error is DynamodbError {
  return error instanceof DynamodbError && error.code === "UnknownOperationException";
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof DynamodbError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
