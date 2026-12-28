/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the API key.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ThethingsstackErrorKind = Extract<
  ProviderErrorKind,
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

/** A failure of this package. */
export class ThethingsstackError extends Error {
  constructor(
    readonly kind: ThethingsstackErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ThethingsstackError";
  }
}

/** A record The Things Stack says, by the name of its error, that it does not have. */
export class NotFoundError extends ThethingsstackError {
  constructor(message: string) {
    super("query", message);
    this.name = "NotFoundError";
  }
}

/**
 * A record one server does not hold although the request was right: a device that is registered in the Identity Server
 * alone, or a gateway without a connection. A caller that shows several servers' parts shows this one as a state.
 */
export class AbsentRecordError extends NotFoundError {
  constructor(message: string) {
    super(message);
    this.name = "AbsentRecordError";
  }
}

export function configError(message: string): ThethingsstackError {
  return new ThethingsstackError("config", message);
}

/** A request text or a path refused before anything is sent. */
export function refusedBeforeSend(message: string): ThethingsstackError {
  return new ThethingsstackError("refused-before-send", `${message} Nothing was sent.`);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ThethingsstackError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
