/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the broker sent unless the raising module says how it was
 * checked, since either may hold the password or a message.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";
import { shownSentence } from "./shown";

/** The contract kinds the package raises. */
export type ActivemqErrorKind = Extract<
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

/** What a refusal says beyond its kind, where a reader goes on by it: nothing of that name, or a number it did not write. */
export type Reason = "missing" | "not-a-number";

/** A failure of this package. */
export class ActivemqError extends Error {
  constructor(
    readonly kind: ActivemqErrorKind,
    message: string,
    readonly reason?: Reason,
  ) {
    super(message);
    this.name = "ActivemqError";
  }
}

export function configError(message: string): ActivemqError {
  return new ActivemqError("config", message);
}

/** A command or a name refused before anything is sent. */
export function refusedBeforeSend(sentence: string): ActivemqError {
  return new ActivemqError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an answer the broker's bridge does not write. */
export function notBridge(): ActivemqError {
  return new ActivemqError("connection", "The answer is not one of the broker's bridge.");
}

/** The failure for an object of the broker that is not there, or no longer. */
export const notThere = (sentence: string): ActivemqError => new ActivemqError("query", shownSentence(sentence));
export const noQueue = (name: string): ActivemqError =>
  notThere(`There is no queue ${name}. Names count capital letters; queues lists them.`);

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ActivemqError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
