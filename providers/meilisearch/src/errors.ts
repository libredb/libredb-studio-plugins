/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the key or a document's value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type MeilisearchErrorKind = Extract<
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

export const MAY_HAVE_RUN = "The write may have been carried out. Look at the tasks before you send it again.";
const NOTHING_WRITTEN = "Nothing was written.";

/** A failure of this package. */
export class MeilisearchError extends Error {
  constructor(
    readonly kind: MeilisearchErrorKind,
    message: string,
    /** The HTTP status of the refusal, where an answer of the server is one. */
    readonly status?: number,
    /** What the server said of it, as a sentence may quote it. */
    readonly words?: string,
  ) {
    super(message);
    this.name = "MeilisearchError";
  }
}

export function configError(message: string): MeilisearchError {
  return new MeilisearchError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): MeilisearchError {
  return new MeilisearchError("refused-before-send", sentence);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(
  kind: MeilisearchErrorKind,
  message: string,
  writes: boolean,
  status?: number,
): MeilisearchError {
  return new MeilisearchError(kind, writes ? `${asSentence(message)} ${MAY_HAVE_RUN}` : message, status);
}

/** The failure of a request that was not sent. */
export function unsent(kind: "cancelled" | "timeout", message: string, writes: boolean): MeilisearchError {
  return new MeilisearchError(kind, writes ? `${message} ${NOTHING_WRITTEN}` : message);
}

/** `work` that comes before a write: where it is cancelled or late, the sentence says that nothing was written. */
export async function beforeWrite<Done>(work: Promise<Done>): Promise<Done> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof MeilisearchError) || (error.kind !== "cancelled" && error.kind !== "timeout")) throw error;
    throw unsent(error.kind, asSentence(error.message), true);
  }
}

/** The failure for an answer Meilisearch does not write. */
export function notMeilisearch(writes = false): MeilisearchError {
  return unsettled("connection", "The server's answer is not one of Meilisearch. Check Host and Port.", writes);
}

const SESSION_CLOSED = "The connection was closed before the request was sent.";

/** The failure of a request to a session that is closed, which no later one can escape. */
export const sessionClosed = (): MeilisearchError => new MeilisearchError("connection", SESSION_CLOSED);

export function isSessionClosed(error: unknown): boolean {
  return error instanceof MeilisearchError && error.message === SESSION_CLOSED;
}

const HOLDS_KEY =
  "The server's answer repeats the API key this connection signs in with, so it is not shown. Where a document holds it, name the other fields to read, or sign in with another key.";

/** The failure for an answer that holds the key. */
export function holdsKey(writes: boolean): MeilisearchError {
  return unsettled("connection", HOLDS_KEY, writes);
}

/** Whether `error` says that an answer to a read holds the key. */
export function isHoldingKey(error: unknown): boolean {
  return error instanceof MeilisearchError && error.message === HOLDS_KEY;
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of what the key may do. */
export function isPermissionRefusal(error: unknown): error is MeilisearchError {
  return error instanceof MeilisearchError && error.kind === "permission";
}

/** Whether `error` is an answer of the server with this HTTP status. */
export function hasStatus(error: unknown, status: number): error is MeilisearchError {
  return error instanceof MeilisearchError && error.status === status;
}

/** Whether `error` says that an answer was larger than it may be. */
export function isTooLarge(error: unknown): error is MeilisearchError {
  return error instanceof MeilisearchError && error.kind === "byte-budget-refusal";
}

/** What `asked` answers, or undefined where the key may not read it. */
export async function permitted<Answered>(asked: Promise<Answered>): Promise<Answered | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return undefined;
  }
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof MeilisearchError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
