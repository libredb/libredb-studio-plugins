/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises (refusals.ts words a server's code). None repeats a password, and none repeats the user.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type LdapErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "query"
  | "offset-unsupported"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** What an error states beside its sentence. */
export interface LdapErrorFacts {
  /** The code of the server's result, where one brought the failure. */
  readonly code?: number;
  /** The place in the user's text, counted from 1. */
  readonly position?: number;
}

/** A failure of this package. */
export class LdapError extends Error {
  constructor(
    readonly kind: LdapErrorKind,
    message: string,
    readonly facts: LdapErrorFacts = {},
  ) {
    super(message);
    this.name = "LdapError";
  }
}

export function configError(message: string): LdapError {
  return new LdapError("config", message);
}

export function connectionError(message: string): LdapError {
  return new LdapError("connection", message);
}

/** A text refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string, position?: number): LdapError {
  return new LdapError("refused-before-send", sentence, position === undefined ? {} : { position });
}

/** Bytes that are not the protocol's. The connection they came from is not used again. */
export function notLdap(): LdapError {
  return connectionError("This is no LDAP server, or its answer breaks the protocol. Check Host and Port.");
}

export function tooLarge(sentence: string): LdapError {
  return new LdapError("byte-budget-refusal", sentence);
}

/** Why `signal` stopped the work: the time of its call was over, or somebody stopped it. */
export function stopped(signal: AbortSignal): LdapError {
  const { name } = (signal.reason ?? {}) as { name?: unknown };
  return name === "TimeoutError"
    ? new LdapError("timeout", "The server did not answer within the time of the call.")
    : new LdapError("cancelled", "The run was stopped.");
}

export function timedOut(sentence: string): LdapError {
  return new LdapError("timeout", sentence);
}

export const NO_EGRESS_SERVICE =
  "This call carries no socket egress service, so the LDAP provider dials nothing: Studio's host passes the service on every call.";

/** Whether `error` is the failure of a result with `code`. */
export function hasCode(error: unknown, code: number): error is LdapError {
  return error instanceof LdapError && error.facts.code === code;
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
  if (!(error instanceof LdapError)) return error;
  const { position } = error.facts;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(position === undefined ? {} : { position }),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
