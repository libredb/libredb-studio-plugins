/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type RqliteErrorKind = Extract<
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

/**
 * What is known of a request that has no answer which settles it: nothing of it reached the server, or the server may
 * have carried it out. A failure without one is what the server said.
 */
type Fate = "not-sent" | "unknown";

/** A failure of this package. */
export class RqliteError extends Error {
  constructor(
    readonly kind: RqliteErrorKind,
    message: string,
    readonly fate?: Fate,
  ) {
    super(message);
    this.name = "RqliteError";
  }
}

export function configError(message: string): RqliteError {
  return new RqliteError("config", message);
}

/** A statement refused before anything is sent; `sentence` says why, without its end. */
export function refusedBeforeSend(sentence: string): RqliteError {
  return new RqliteError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure of a request that never reached the server. */
export const unsent = (kind: RqliteErrorKind, message: string): RqliteError =>
  new RqliteError(kind, message, "not-sent");

/** The failure of a request that ended without an answer that settles it. */
export const unsettled = (kind: RqliteErrorKind, message: string): RqliteError =>
  new RqliteError(kind, message, "unknown");

/** The failure for an answer rqlite does not write. */
export function notRqlite(): RqliteError {
  return unsettled("connection", "The answer is not one of rqlite. Check Host and Port.");
}

const LOOK = "Look before you run it again.";
export const MAY_HAVE_RUN = `rqlite may have carried it out. ${LOOK}`;

/** The failure of a write, which also says what is known to have become of it. */
export function toldOfWrite(error: RqliteError): RqliteError {
  if (error.fate === undefined) return error;
  const known = error.fate === "not-sent" ? "Nothing was run." : MAY_HAVE_RUN;
  return new RqliteError(error.kind, `${asSentence(error.message)} ${known}`, error.fate);
}

/** What was asked, or undefined where the user's rights refuse it. */
export async function whereAnswered<Value>(asked: Promise<Value>): Promise<Value | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isPermission(error)) return undefined;
    throw error;
  }
}

/** Whether `error` is the server's refusal of the user, for what was asked. */
function isPermission(error: unknown): boolean {
  return error instanceof RqliteError && error.kind === "permission";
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
  if (!(error instanceof RqliteError)) return error;
  const { kind, message } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
