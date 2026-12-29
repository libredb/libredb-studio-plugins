/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. The server answers with a code and no text, so every sentence is the package's (refusals.ts words a code).
 * None repeats a value, a password or a hash.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ZookeeperErrorKind = Extract<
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

/** A failure of this package. */
export class ZookeeperError extends Error {
  constructor(
    readonly kind: ZookeeperErrorKind,
    message: string,
    /** The code of the server's reply, where one brought the failure. */
    readonly code?: number,
  ) {
    super(message);
    this.name = "ZookeeperError";
  }
}

/** A reply whose code is no success, before the module that asked words it. */
export class ReplyCode extends Error {
  constructor(readonly code: number) {
    super(`The server answered with the error ${code}.`);
    this.name = "ReplyCode";
  }
}

export function configError(message: string): ZookeeperError {
  return new ZookeeperError("config", message);
}

export function connectionError(message: string): ZookeeperError {
  return new ZookeeperError("connection", message);
}

/** A command or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): ZookeeperError {
  return new ZookeeperError("refused-before-send", sentence);
}

/** Bytes that are not the protocol's. The connection they came from is not used again. */
export function notZookeeper(): ZookeeperError {
  return connectionError("The answer is not one of ZooKeeper. Check Host and Port.");
}

export function tooLarge(sentence: string): ZookeeperError {
  return new ZookeeperError("byte-budget-refusal", sentence);
}

/** Why `signal` stopped the work: the time of its call was over, or somebody stopped it. */
export function stopped(signal: AbortSignal): ZookeeperError {
  const { name } = (signal.reason ?? {}) as { name?: unknown };
  return name === "TimeoutError"
    ? new ZookeeperError("timeout", "The server did not answer within the time of the call.")
    : new ZookeeperError("cancelled", "The run was stopped.");
}

export function noAnswerIn(timeoutMs: number): ZookeeperError {
  const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
  return new ZookeeperError("timeout", `The server did not answer in ${seconds} second${seconds === 1 ? "" : "s"}.`);
}

export const NO_EGRESS_SERVICE =
  "This call carries no socket egress service, so the ZooKeeper provider dials nothing: Studio's host passes the service on every call.";

/** Whether `error` is the failure of a reply with `code`. */
export function hasCode(error: unknown, code: number): error is ZookeeperError {
  return error instanceof ZookeeperError && error.code === code;
}

/** The refusals the open's egress service raised or handed a socket, which leave the package as the very object. */
const EGRESS_REFUSALS = new WeakSet<Error>();

export function recordEgressRefusal(error: Error): void {
  EGRESS_REFUSALS.add(error);
}

export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && EGRESS_REFUSALS.has(error);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ZookeeperError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
