/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the key or a document's value.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type TypesenseErrorKind = Extract<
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

/**
 * A cause another module acts on: a path the server does not have, an object it does not have, and a page of hits that
 * is larger than it gives, with the number it gives.
 */
export type Cause =
  { readonly is: "no-route" | "no-object" } | { readonly is: "page-too-large"; readonly most: number };

/** A failure of this package. */
export class TypesenseError extends Error {
  constructor(
    readonly kind: TypesenseErrorKind,
    message: string,
    /** What it is beside its kind, where another module has to tell it from others of that kind. */
    readonly cause?: Cause,
  ) {
    super(message);
    this.name = "TypesenseError";
  }
}

export function configError(message: string): TypesenseError {
  return new TypesenseError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): TypesenseError {
  return new TypesenseError("refused-before-send", sentence);
}

/** The failure for an answer Typesense does not write. */
export function notTypesense(): TypesenseError {
  return new TypesenseError("connection", "The server's answer is not one of Typesense. Check Host and Port.");
}

/** The failure of a request to a session that is closed, which no later one can escape. */
export const sessionClosed = (): TypesenseError =>
  new TypesenseError("connection", "The connection was closed before the request was sent.");

/** The failure for an answer that holds the key. */
export const holdsKey = (): TypesenseError =>
  new TypesenseError(
    "connection",
    "The server's answer repeats the API key this connection signs in with, so it is not shown. Where a document holds it, name the other fields in include_fields, or sign in with another key.",
  );

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Whether `error` is the server's refusal of what the key may do. */
export function isPermissionRefusal(error: unknown): error is TypesenseError {
  return error instanceof TypesenseError && error.kind === "permission";
}

/** Whether `error` has this cause. */
export function hasCause(error: unknown, is: Cause["is"]): boolean {
  return error instanceof TypesenseError && error.cause?.is === is;
}

/** Whether `error` says that an answer was larger than it may be. */
export function isTooLarge(error: unknown): error is TypesenseError {
  return error instanceof TypesenseError && error.kind === "byte-budget-refusal";
}

/** What `asked` answers, or undefined where the key may not read it. */
export async function permitted<Answered>(asked: Promise<Answered>): Promise<Answered | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return undefined;
  }
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof TypesenseError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
