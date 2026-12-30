/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type IrisErrorKind = Extract<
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
  /** The number behind `SQLCODE`, or the API's own number of an error that has none. */
  readonly code?: number | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
  /** Whether a stop ended the request before anything of it left this process. */
  readonly neverSent?: boolean;
  /** Whether the server ended the statement because somebody asked it to. */
  readonly interrupted?: boolean;
  /** Whether the API failed while it wrote the answer, so the statement itself was carried out or may have been. */
  readonly answering?: boolean;
  /** Whether the web server in front ended the wait. */
  readonly waitedOut?: boolean;
  /** Whether the API could not write a value of the answer, so the same read asked for as text may be answered. */
  readonly unwritable?: boolean;
}

/** A failure of this package. */
export class IrisError extends Error {
  constructor(
    readonly kind: IrisErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "IrisError";
  }
}

export function configError(message: string): IrisError {
  return new IrisError("config", message);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): IrisError {
  return new IrisError("refused-before-send", sentence);
}

/** The failure for an answer this API does not write. */
export function notIris(): IrisError {
  return new IrisError(
    "connection",
    "The answer is not one of the source code API of InterSystems IRIS. Check Host, Port and Path prefix.",
    { unsettled: true },
  );
}

/** Whether the server read a statement and refused it, rather than failed or gave no answer. */
export function isRefusal(error: unknown): error is IrisError {
  return error instanceof IrisError && error.facts.code !== undefined;
}

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof IrisError)) return error;
  const { kind, message } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
