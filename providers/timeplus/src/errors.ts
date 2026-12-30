/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type TimeplusErrorKind = Extract<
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
  /** The server's number for what was wrong, where an answer of its own says so. */
  readonly code?: number | undefined;
  /** Whether that error ended a read which was waiting for new rows of a stream. */
  readonly waited?: boolean;
  /** Where the fault is in the text that was sent, from 1, in bytes. */
  readonly at?: number | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
  /** Whether a stop ended the request before anything of it left this process. */
  readonly neverSent?: boolean;
}

/** A failure of this package. */
export class TimeplusError extends Error {
  constructor(
    readonly kind: TimeplusErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
    /** Where the fault is in the user's own text, from 1. */
    readonly position?: number,
  ) {
    super(message);
    this.name = "TimeplusError";
  }
}

export function configError(message: string): TimeplusError {
  return new TimeplusError("config", message);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): TimeplusError {
  return new TimeplusError("refused-before-send", sentence);
}

/** The failure for an answer Timeplus Proton does not write. */
export function notProton(): TimeplusError {
  return new TimeplusError("connection", "The answer is not one of Timeplus Proton. Check Host and Port.", {
    unsettled: true,
  });
}

/** Whether `error` is an answer of the server with this number. */
export function hasCode(error: unknown, code: number): boolean {
  return error instanceof TimeplusError && error.facts.code === code;
}

/** Whether the server read a statement of the package's and refused it, rather than failed or gave no answer. */
export function isRefusal(error: unknown): error is TimeplusError {
  return error instanceof TimeplusError && error.facts.code !== undefined && /^(?:query|permission)$/.test(error.kind);
}

/** What was asked, or undefined where the server refused it, as it does what a user may not read. */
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
  if (!(error instanceof TimeplusError)) return error;
  const { kind, message, position } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(kind === "query" && position !== undefined ? { position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
