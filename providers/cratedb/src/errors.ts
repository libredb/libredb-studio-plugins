/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type CratedbErrorKind = Extract<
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
  /** The HTTP status of the refusal, where an answer of the server is one. */
  readonly status?: number | undefined;
  /** The server's own code of the refusal. */
  readonly code?: number | undefined;
  /** The line and the column of the fault in the text that was sent, each from 1. */
  readonly place?: readonly [line: number, column: number] | undefined;
  /** Whether the request may have reached the server without an answer that says what became of it. */
  readonly unsettled?: boolean;
  /** Whether the statement was ended on the server, by whoever it was. */
  readonly isKilled?: boolean;
  /** Whether a stop ended the request before anything of it left this process. */
  readonly neverSent?: boolean;
}

/** A failure of this package. */
export class CratedbError extends Error {
  constructor(
    readonly kind: CratedbErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
    /** Where the fault is in the user's own text, from 1. */
    readonly position?: number,
  ) {
    super(message);
    this.name = "CratedbError";
  }
}

export function configError(message: string): CratedbError {
  return new CratedbError("config", message);
}

/** A statement or a name refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): CratedbError {
  return new CratedbError("refused-before-send", sentence);
}

/** The failure for an answer CrateDB does not write. */
export function notCratedb(facts: FailureFacts = { unsettled: true }): CratedbError {
  return new CratedbError("connection", "The answer is not one of CrateDB. Check Host and Port.", facts);
}

/** The failure for an answer whose end never came. */
export const brokeOff = (): CratedbError =>
  new CratedbError("connection", "The answer broke off before its end, so the rows shown are not all.", {
    unsettled: true,
  });

/** A time as a sentence says it. */
export function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The codes for a name this user may not see, which are those for one that is not there, and for a missing right. */
const OUT_OF_SIGHT = new Set<number | undefined>([4041, 4045, 4011]);

/** Whether the server refused a request of the package's because of what this user may see. */
export function isOutOfSight(error: unknown): boolean {
  return error instanceof CratedbError && OUT_OF_SIGHT.has(error.facts.code);
}

/** Whether the server read a statement of the package's and refused it, rather than failed or gave no answer. */
export function isRefusal(error: unknown): error is CratedbError {
  return error instanceof CratedbError && error.facts.status !== undefined && /^(?:query|permission)$/.test(error.kind);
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
  if (!(error instanceof CratedbError)) return error;
  const { kind, message, position } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(kind === "query" && position !== undefined ? { position } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
