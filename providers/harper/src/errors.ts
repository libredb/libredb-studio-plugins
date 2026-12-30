/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or a value of a table.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type HarperErrorKind = Extract<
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
export class HarperError extends Error {
  constructor(
    readonly kind: HarperErrorKind,
    message: string,
    readonly fate?: Fate,
  ) {
    super(message);
    this.name = "HarperError";
  }
}

export function configError(message: string): HarperError {
  return new HarperError("config", message);
}

/** How to have Harper go by an index to the rows of a MIN or a MAX. */
export const BY_AN_INDEX =
  "Add a condition on the key of the first table that each of its rows meets, as in WHERE id > 0. In a join that is enough where the ON names the key of each joined table or a column of it with an index. Any other JOIN takes a condition on the key of each table, and a LEFT JOIN needs that index. Write a RIGHT JOIN as a LEFT JOIN.";

/** A statement refused before anything is sent; `sentence` says why, without its end. */
export function refusedBeforeSend(sentence: string): HarperError {
  return new HarperError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure of a request that never reached the server. */
export const unsent = (kind: HarperErrorKind, message: string): HarperError =>
  new HarperError(kind, message, "not-sent");

/** The failure of a request that ended without an answer that settles it. */
export const unsettled = (kind: HarperErrorKind, message: string): HarperError =>
  new HarperError(kind, message, "unknown");

/** The failure for an answer Harper does not write. */
export function notHarper(): HarperError {
  return unsettled("connection", "The answer is not one of Harper's operations API. Check Host and Port.");
}

const LOOK = "Look before you run it again.";
const MAY_HAVE_RUN = `Harper may have carried it out. ${LOOK}`;

/** The failure of a write, which also says what is known to have become of it. */
export function toldOfWrite(error: HarperError): HarperError {
  if (error.fate === undefined) return error;
  const known = error.fate === "not-sent" ? "Nothing was run." : MAY_HAVE_RUN;
  return new HarperError(error.kind, `${asSentence(error.message)} ${known}`, error.fate);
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
  return error instanceof HarperError && error.kind === "permission";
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
  if (!(error instanceof HarperError)) return error;
  const { kind, message } = error;
  const thrown = providerError(kind, {
    message,
    ...(kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
