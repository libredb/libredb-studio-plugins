/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type GreptimedbErrorKind = Extract<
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
  /** The server's own code of the refusal. */
  readonly code?: number | undefined;
  /** The line and the column of the fault in the text that was sent, each from 1, a column being one character. */
  readonly place?: readonly [line: number, column: number] | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
  /** Whether a stop ended the request before anything of it left this process. */
  readonly neverSent?: boolean;
}

/** A failure of this package. */
export class GreptimedbError extends Error {
  constructor(
    readonly kind: GreptimedbErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
    /** Where the fault is in the user's own text, from 1. */
    readonly position?: number,
  ) {
    super(message);
    this.name = "GreptimedbError";
  }
}

export function configError(message: string): GreptimedbError {
  return new GreptimedbError("config", message);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): GreptimedbError {
  return new GreptimedbError("refused-before-send", sentence);
}

/** The failure for an answer GreptimeDB does not write. */
export function notGreptimedb(): GreptimedbError {
  return new GreptimedbError("connection", "The answer is not one of GreptimeDB. Check Host and Port.", {
    unsettled: true,
  });
}

/** Whether the server refused what was asked with this code of its own. */
export function hasCode(error: unknown, code: number): error is GreptimedbError {
  return error instanceof GreptimedbError && error.facts.code === code;
}

/** The codes of a failure over one statement alone: a view whose table is gone is answered with one of them. */
const OF_ONE_STATEMENT = new Set([1000, 1001, 1002, 1003, 3001]);

/** Whether the server read a statement of the package's and refused it, rather than was out of reach or of room. */
export function isRefusal(error: unknown): error is GreptimedbError {
  if (!(error instanceof GreptimedbError) || error.facts.status === undefined) return false;
  if (error.kind === "database") return OF_ONE_STATEMENT.has(error.facts.code ?? 0);
  return error.kind === "query" || error.kind === "permission";
}

/** What was asked, or undefined where the server refused it, as one does that has no such table or column. */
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
  if (!(error instanceof GreptimedbError)) return error;
  const { kind, message, position } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(kind === "query" && position !== undefined ? { position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
