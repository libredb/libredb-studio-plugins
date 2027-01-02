/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. Studio logs the sentence of an error, and a search holds names and numbers of patients, so no sentence repeats
 * a value of a search, and a text of the archive's only as refusals.ts lets it through.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type DicomwebErrorKind = Extract<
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

/** What an answer that is a failure came with, for a module that has to tell it from others. */
export interface Answered {
  readonly status: number;
}

/** A failure of this package. */
export class DicomwebError extends Error {
  constructor(
    readonly kind: DicomwebErrorKind,
    message: string,
    readonly answered?: Answered,
  ) {
    super(message);
    this.name = "DicomwebError";
  }
}

export function configError(message: string): DicomwebError {
  return new DicomwebError("config", message);
}

/** A request refused before anything is sent. */
export function notSent(sentence: string): DicomwebError {
  return new DicomwebError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an address where no archive answers. */
export const notDicomweb = (): DicomwebError =>
  new DicomwebError("connection", "No DICOMweb archive answers at this address. Check Host, Port and Base path.");

/** The failure for an answer that is not one to what was asked for. */
export const notAskedFor = (sentence: string, answered?: Answered): DicomwebError =>
  new DicomwebError("database", `${sentence} Nothing of it is shown.`, answered);

/** The failure of a request to a session that is closed, which no later one can escape. */
export const sessionClosed = (): DicomwebError =>
  new DicomwebError("connection", "The connection was closed before the request was sent.");

/** A text of the archive's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` says that an answer was larger than it may be. */
export function isTooLarge(error: unknown): error is DicomwebError {
  return error instanceof DicomwebError && error.kind === "byte-budget-refusal";
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof DicomwebError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
