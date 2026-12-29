/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the token or a value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ConsulErrorKind = Extract<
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

/** What is known of a request that has no answer: it was not sent, or it may have been carried out. */
type Fate = "not-sent" | "unknown";

export const MAY_HAVE_RUN = "The write may have been carried out. Read the keys before you send it again.";
const NOTHING_WRITTEN = "Nothing was written.";

/** A failure of this package. */
export class ConsulError extends Error {
  constructor(
    readonly kind: ConsulErrorKind,
    message: string,
    /** Of a write alone, where the server did not say what became of it. */
    readonly fate?: Fate,
  ) {
    super(message);
    this.name = "ConsulError";
  }
}

/** The failure of a call whose answers are larger than they may be together. */
export class TotalReached extends ConsulError {
  constructor(message: string) {
    super("byte-budget-refusal", message);
  }
}

export function configError(message: string): ConsulError {
  return new ConsulError("config", message);
}

/** A command or a path refused before anything is sent; `sentence` says why, without its end. */
export function refusedBeforeSend(sentence: string): ConsulError {
  return new ConsulError("refused-before-send", `${sentence} Nothing was sent.`);
}

/**
 * A request that ended without an answer that settles it. A write that ended so may have been carried out, and the
 * sentence says it: no request is sent a second time to find out.
 */
export function unsettled(kind: ConsulErrorKind, message: string, writes: boolean): ConsulError {
  return writes
    ? new ConsulError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`, "unknown")
    : new ConsulError(kind, message);
}

/** The failure of a request that never reached the server. */
export function unsent(kind: ConsulErrorKind, message: string, writes: boolean): ConsulError {
  return writes ? new ConsulError(kind, `${message} ${NOTHING_WRITTEN}`, "not-sent") : new ConsulError(kind, message);
}

/** The failure for an answer Consul does not write. */
export function notConsul(writes = false): ConsulError {
  return unsettled("connection", "The server's answer is not one of Consul. Check Host and Port.", writes);
}

const HOLDS_TOKEN = "The server's answer repeats the ACL token of this connection, so it is not shown.";
const READ_HOLDS_TOKEN = `${HOLDS_TOKEN} Name other keys to read.`;

/** The failure for an answer that holds the token. */
export function holdsToken(writes: boolean): ConsulError {
  return unsettled("connection", writes ? HOLDS_TOKEN : READ_HOLDS_TOKEN, writes);
}

/** Whether `error` says that an answer to a read holds the token. */
export function isHoldingToken(error: unknown): boolean {
  return error instanceof ConsulError && error.message === READ_HOLDS_TOKEN;
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of what the token may do. */
export function isPermissionRefusal(error: unknown): error is ConsulError {
  return error instanceof ConsulError && error.kind === "permission";
}

/** Whether `error` says that one answer was larger than it may be. */
export function isTooLarge(error: unknown): error is ConsulError {
  return error instanceof ConsulError && error.kind === "byte-budget-refusal" && !(error instanceof TotalReached);
}

/**
 * Whether `error` is about the one answer that was asked for and not about the connection: the token may not read it,
 * it is too large, or it holds the token, as the output of a check may. What else a call asks for stands beside it.
 */
export function isOfOneAnswer(error: unknown): error is ConsulError {
  return isPermissionRefusal(error) || isTooLarge(error) || isHoldingToken(error);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ConsulError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
