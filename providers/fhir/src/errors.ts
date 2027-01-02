/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. Studio logs the sentence of an error, and a search holds names and numbers of patients, so no sentence repeats
 * a value of a search, and a text of the server's only as refusals.ts lets it through.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type FhirErrorKind = Extract<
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

/** What a refusal of the server came with, for a module that has to tell it from others. */
export interface Refused {
  readonly status: number;
  /** What its OperationOutcome says, or undefined where it came with none. */
  readonly said: string | undefined;
}

/** A failure of this package. */
export class FhirError extends Error {
  constructor(
    readonly kind: FhirErrorKind,
    message: string,
    readonly refused?: Refused,
  ) {
    super(message);
    this.name = "FhirError";
  }
}

export function configError(message: string): FhirError {
  return new FhirError("config", message);
}

/** A request refused before anything is sent. */
export function notSent(sentence: string): FhirError {
  return new FhirError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an address where no FHIR server answers. */
export const notFhir = (): FhirError =>
  new FhirError("connection", "No FHIR server answers at this address. Check Host, Port and Base path.");

/** The failure for an answer that is not one to what was asked for. */
export const notAskedFor = (sentence: string): FhirError =>
  new FhirError("database", `${sentence} Nothing of it is shown.`);

/** The failure of a request to a session that is closed, which no later one can escape. */
export const sessionClosed = (): FhirError =>
  new FhirError("connection", "The connection was closed before the request was sent.");

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` says that an answer was larger than it may be. */
export function isTooLarge(error: unknown): error is FhirError {
  return error instanceof FhirError && error.kind === "byte-budget-refusal";
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof FhirError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
