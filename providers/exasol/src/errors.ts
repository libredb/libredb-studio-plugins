/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. A text of the server's enters a sentence in `refusals.ts` alone, which cleans it first, and a text the user
 * typed only where the raising module says how it is shown.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type ExasolErrorKind = Extract<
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

/** Where the server says a statement went wrong: both numbers count from 1. */
export interface Place {
  readonly line: number;
  readonly column: number;
}

/** A failure of this package. */
export class ExasolError extends Error {
  constructor(
    readonly kind: ExasolErrorKind,
    message: string,
    /** The server's SQL code, where an answer of the server is the failure. */
    readonly code?: string,
    readonly place?: Place,
  ) {
    super(message);
    this.name = "ExasolError";
  }
}

/** A connection that ended with no word of the server's, whatever was being waited for. */
export class ConnectionLostError extends ExasolError {
  constructor() {
    super("connection", "The connection ended before the server's answer.");
    this.name = "ConnectionLostError";
  }
}

export function configError(message: string): ExasolError {
  return new ExasolError("config", message);
}

export function connectionError(message: string): ExasolError {
  return new ExasolError("connection", message);
}

/** A statement refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): ExasolError {
  return new ExasolError("refused-before-send", sentence);
}

/** The same failure with `sentence` behind its own. */
export function withSentence({ kind, message, code, place }: ExasolError, sentence: string): ExasolError {
  return new ExasolError(kind, `${message} ${sentence}`, code, place);
}

/** A message that is not the protocol's, or not the answer to what was asked. */
export function unreadable(): ExasolError {
  return connectionError("Exasol sent a message this package cannot read.");
}

/** Why `signal` stopped a call: its time was over, or somebody ended it. */
export function stopped(signal: AbortSignal): ExasolError {
  const reason: unknown = signal.reason;
  if (reason instanceof ExasolError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? new ExasolError("timeout", "The server did not answer within the time of the call.")
    : new ExasolError("cancelled", "The call was cancelled.");
}

/** Whether `error` is the server's word on one statement, after which its session goes on. */
export function isAnswer(error: unknown): error is ExasolError {
  return error instanceof ExasolError && error.code !== undefined && error.kind !== "connection";
}

export const NOT_EXASOL = "The answer is not one of Exasol. Check Host and Port.";
export const SESSION_CLOSED = "This connection was closed.";
export const UNANSWERED = "The server did not answer in time. Check Host and Port.";
export const SERVER_WITHOUT_TLS =
  "The server does not speak TLS on this port. Check Host and Port: Exasol listens on 8563 unless configured otherwise.";

/** The refusals the call's egress service raised or handed a socket, which leave the package as the very object. */
const EGRESS_REFUSALS = new WeakSet<Error>();

export function recordEgressRefusal(error: Error): void {
  EGRESS_REFUSALS.add(error);
}

export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && EGRESS_REFUSALS.has(error);
}

const LINE_FEED = 10;

/**
 * The place of `place` in `statement`, counted from 1 in UTF-16 units, or undefined where it lies outside. The server
 * counts characters, of which some are two units.
 */
function positionOf({ line, column }: Place, statement: string): number | undefined {
  let start = 0;
  for (let passed = 1; passed < line; passed += 1) {
    start = statement.indexOf("\n", start) + 1;
    if (start === 0) return undefined;
  }
  let at = start;
  for (let passed = 1; passed < column; passed += 1) {
    const character = statement.codePointAt(at);
    if (character === undefined || character === LINE_FEED) return undefined;
    at += character > 0xffff ? 2 : 1;
  }
  return at + 1;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package. `statement` is
 * the text a place of the server's counts in.
 */
export function toThrown(error: unknown, statement?: string): unknown {
  if (!(error instanceof ExasolError)) return error;
  const { kind, message, code, place } = error;
  const position =
    kind !== "query" || place === undefined || statement === undefined ? undefined : positionOf(place, statement);
  const thrown = providerError(kind, {
    message,
    ...(code === undefined ? {} : { sqlState: code }),
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(position === undefined ? {} : { position }),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
