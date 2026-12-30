/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ManticoreErrorKind = Extract<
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

/** What a failure carries beside its kind and its sentence. */
export interface FailureFacts {
  /** The HTTP status of the refusal, where an answer of the server is one. */
  readonly status?: number | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
  /** Whether a stop ended the request before anything of it left this process. */
  readonly neverSent?: boolean;
}

/** A failure of this package. */
export class ManticoreError extends Error {
  constructor(
    readonly kind: ManticoreErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "ManticoreError";
  }
}

export function configError(message: string): ManticoreError {
  return new ManticoreError("config", message);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): ManticoreError {
  return new ManticoreError("refused-before-send", sentence);
}

/** The failure for an answer Manticore does not write. It may stand behind a statement that was carried out. */
export function notManticore(): ManticoreError {
  return new ManticoreError("connection", "This address did not answer as Manticore does. Check Host and Port.", {
    unsettled: true,
  });
}

/** Whether the server read a statement of the package's and refused it, rather than failed or gave no answer. */
export function isRefusal(error: unknown): error is ManticoreError {
  return (
    error instanceof ManticoreError && error.facts.status !== undefined && /^(?:query|permission)$/.test(error.kind)
  );
}

/** What was asked, or undefined where the server refused it, as an older one does a function it does not have. */
export async function whereAnswered<Value>(asked: Promise<Value>): Promise<Value | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isRefusal(error)) return undefined;
    throw error;
  }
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
  if (!(error instanceof ManticoreError)) return error;
  const { kind, message } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
