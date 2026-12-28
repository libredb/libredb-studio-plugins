/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a record's value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ChromadbErrorKind = Extract<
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

const MAY_HAVE_RUN = "The write may have been carried out. Read the records before you send it again.";

/** A failure of this package. */
export class ChromadbError extends Error {
  constructor(
    readonly kind: ChromadbErrorKind,
    message: string,
    /** The HTTP status of the refusal, where an answer of the server is one. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "ChromadbError";
  }
}

export function configError(message: string): ChromadbError {
  return new ChromadbError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): ChromadbError {
  return new ChromadbError("refused-before-send", sentence);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(kind: ChromadbErrorKind, message: string, writes: boolean, status?: number): ChromadbError {
  return new ChromadbError(kind, writes ? `${asSentence(message)} ${MAY_HAVE_RUN}` : message, status);
}

/** `work` that comes before a write: where it is cancelled or late, the sentence says that nothing was written. */
export async function beforeWrite<Done>(work: Promise<Done>): Promise<Done> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof ChromadbError) || (error.kind !== "cancelled" && error.kind !== "timeout")) throw error;
    throw new ChromadbError(error.kind, `${asSentence(error.message)} Nothing was written.`);
  }
}

/** The failure for an answer Chroma does not write. */
export function notChroma(writes = false): ChromadbError {
  return unsettled("connection", "The answer is not one of Chroma. Check Host and Port.", writes);
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of what the user may do. */
export function isPermissionRefusal(error: unknown): error is ChromadbError {
  return error instanceof ChromadbError && error.kind === "permission";
}

/** Whether `error` is an answer of the server with this HTTP status. */
export function hasStatus(error: unknown, status: number): error is ChromadbError {
  return error instanceof ChromadbError && error.status === status;
}

/** Whether `error` says that an answer was larger than one request may take. */
export function isTooLarge(error: unknown): error is ChromadbError {
  return error instanceof ChromadbError && error.kind === "byte-budget-refusal";
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ChromadbError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
