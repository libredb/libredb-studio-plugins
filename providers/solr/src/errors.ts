/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a document's value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SolrErrorKind = Extract<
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

const MAY_HAVE_RUN = "The write may have been carried out. Read the documents before you send it again.";

/** A failure of this package. */
export class SolrError extends Error {
  constructor(
    readonly kind: SolrErrorKind,
    message: string,
    /** The HTTP status of the refusal, where an answer of the server is one. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "SolrError";
  }
}

/** Whether an answer was larger than it may be, so that fewer documents may fit. */
export function isTooLarge(error: unknown): error is SolrError {
  return error instanceof SolrError && error.kind === "byte-budget-refusal";
}

export function configError(message: string): SolrError {
  return new SolrError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): SolrError {
  return new SolrError("refused-before-send", sentence);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(kind: SolrErrorKind, message: string, writes: boolean, status?: number): SolrError {
  return new SolrError(kind, writes ? `${asSentence(message)} ${MAY_HAVE_RUN}` : message, status);
}

/** The failure for an answer Solr does not write. */
export function notSolr(writes = false): SolrError {
  return unsettled("connection", "The answer is not one of Solr. Check Host, Port and Path prefix.", writes);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of what the user may do. */
export function isPermissionRefusal(error: unknown): error is SolrError {
  return error instanceof SolrError && error.kind === "permission";
}

/**
 * Whether `error` refuses one thing to this user: a missing permission, or a sign-in the server asks for there alone,
 * as it may of a user without one.
 */
export function isAccessRefusal(error: unknown): error is SolrError {
  return isPermissionRefusal(error) || hasStatus(error, 401);
}

/** Whether `error` is an answer of the server with this HTTP status. */
export function hasStatus(error: unknown, status: number): error is SolrError {
  return error instanceof SolrError && error.status === status;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SolrError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
