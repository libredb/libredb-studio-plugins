/**
 * The Firestore provider's failures, each a class of the contract kind it is raised to Studio as.
 *
 * Each class is named as the Studio class the legacy provider raised for the same failure, except where a console run
 * is refused before it is sent, which the legacy provider raised as its query error; so the ported modules keep their
 * sentences and their branches unchanged: a configuration, a name or a cursor refused before any request is
 * `DatabaseConfigError`, a refusal of the console's parser or compiler, or an answer the package could not read as a
 * result, `QueryError`, a credential Google refused, or a key the package cannot sign with, `AuthenticationError`, a
 * request that did not complete `ConnectionError` (the transport's failure extends it), a deadline `TimeoutError` and a
 * cancel `QueryCancelledError`; a console run whose statement the parser or the compiler refused, a run id the registry
 * refused and an Explain on the emulator are `RefusedBeforeSendError`; the agent's read raises `RefusedBeforeSendError`
 * for a request the closed table refused and the three budget refusals, as the legacy agent read did. None of them is
 * Studio's class: the package imports nothing of Studio's core, and Studio reads only the kind each one carries. Unlike
 * Studio's classes, none carries the type-id: the package serves one engine, and the engine is the call's, never the
 * error's.
 *
 * The record turns each failure of these classes into the SDK's `providerError` of its kind at the contract's edge
 * (`toThrown`). Anything that is not one of them is not the package's declared refusal and leaves as itself: a refusal
 * of the call's egress service or of the run's read allowance, each Studio's own answer, and a defect of the package.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type FirestoreErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "query"
  | "authentication"
  | "timeout"
  | "cancelled"
  | "refused-before-send"
  | "row-budget-refusal"
  | "byte-budget-refusal"
  | "time-budget-refusal"
>;

/** A failure of this package, carrying the contract kind Studio answers it as. */
export class FirestoreFailure extends Error {
  constructor(
    message: string,
    readonly kind: FirestoreErrorKind,
  ) {
    super(message);
    this.name = "FirestoreFailure";
  }
}

/** A configuration, a name or a cursor the package refuses before any request is sent: the contract's `config` kind. */
export class DatabaseConfigError extends FirestoreFailure {
  constructor(message: string) {
    super(message, "config");
    this.name = "DatabaseConfigError";
  }
}

/**
 * A refusal of the console's lexer, parser or compiler, or an answer the package could not read as a result: the
 * contract's `query` kind. The console's refusal carries the UTF-16 offset in the statement it names, as the legacy
 * class did, and leaves a console run as a `RefusedBeforeSendError` (`console/execute.ts`). The budget
 * refusals below are each a kind of their own and extend it, as Studio's classes of those kinds extend Studio's query
 * error, so a branch that asks whether a failure is a query error reads them as the legacy branch did.
 */
export class QueryError extends FirestoreFailure {
  constructor(
    message: string,
    readonly position?: number,
    kind: "query" | "row-budget-refusal" | "byte-budget-refusal" | "time-budget-refusal" = "query",
  ) {
    super(message, kind);
    this.name = "QueryError";
  }
}

/**
 * A request the package refused before anything was sent: the contract's `refused-before-send` kind. A refused console
 * statement carries the UTF-16 offset it names, from 0 as `QueryError`'s is.
 */
export class RefusedBeforeSendError extends FirestoreFailure {
  constructor(
    message: string,
    readonly position?: number,
  ) {
    super(message, "refused-before-send");
    this.name = "RefusedBeforeSendError";
  }
}

/** An agent read's answer past its row budget, refused rather than cut. */
export class RowBudgetRefusal extends QueryError {
  constructor(message: string) {
    super(message, undefined, "row-budget-refusal");
    this.name = "RowBudgetRefusal";
  }
}

/** An agent read's answer past its byte budget, refused rather than cut. */
export class ByteBudgetRefusal extends QueryError {
  constructor(message: string) {
    super(message, undefined, "byte-budget-refusal");
    this.name = "ByteBudgetRefusal";
  }
}

/** An agent read that did not finish within its time budget. */
export class TimeBudgetRefusal extends QueryError {
  constructor(message: string) {
    super(message, undefined, "time-budget-refusal");
    this.name = "TimeBudgetRefusal";
  }
}

/** Whether `error` is one of the three budget refusals, which keep their class and kind on every path. */
export function isBudgetRefusal(error: unknown): error is RowBudgetRefusal | ByteBudgetRefusal | TimeBudgetRefusal {
  return error instanceof RowBudgetRefusal || error instanceof ByteBudgetRefusal || error instanceof TimeBudgetRefusal;
}

/**
 * A credential Google's token endpoint refused, or a service-account key the package cannot sign with: the contract's
 * `authentication` kind.
 */
export class AuthenticationError extends FirestoreFailure {
  constructor(message: string) {
    super(message, "authentication");
    this.name = "AuthenticationError";
  }
}

/** A request that did not complete, for a reason that is not a deadline or a cancel: the contract's `connection` kind. */
export class ConnectionError extends FirestoreFailure {
  constructor(message: string) {
    super(message, "connection");
    this.name = "ConnectionError";
  }
}

/** A request that did not finish within its deadline: the contract's `timeout` kind. */
export class TimeoutError extends FirestoreFailure {
  constructor(message: string) {
    super(message, "timeout");
    this.name = "TimeoutError";
  }
}

/** A request the caller cancelled: the contract's `cancelled` kind. */
export class QueryCancelledError extends FirestoreFailure {
  constructor(message: string) {
    super(message, "cancelled");
    this.name = "QueryCancelledError";
  }
}

/**
 * `error` as it leaves the record: a failure of this package as the SDK's provider error of its kind and its message,
 * with outcome not-sent on a refusal before anything was sent and that refusal's offset as the contract's position,
 * which counts from 1, carrying the failure as its `cause` (installed as the `Error` constructor's `cause` option
 * installs it: writable, configurable and not enumerable, since `providerError`'s details hold no cause); anything else
 * as itself.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof FirestoreFailure)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(error instanceof RefusedBeforeSendError && error.position !== undefined
      ? { position: error.position + 1 }
      : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
