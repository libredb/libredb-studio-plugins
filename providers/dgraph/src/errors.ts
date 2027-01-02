/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the credential or a value of a node.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type DgraphErrorKind = Extract<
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

/** What a failure is beside its kind, where Studio or another module acts on it. */
export interface Facts {
  /** Where the fault stands in the query's text, counted from 1. */
  readonly position?: number;
  /** Dgraph takes the token no longer, and may take a new one. */
  readonly isTokenRefused?: true;
  /** The address itself is kept from this user, or a proxy does not pass it on. */
  readonly isWithheld?: true;
  /** The answer's end never came, and what came before it is right. */
  readonly isCutShort?: true;
}

/** A failure of this package. */
export class DgraphError extends Error {
  constructor(
    readonly kind: DgraphErrorKind,
    message: string,
    readonly facts: Facts = {},
  ) {
    super(message);
    this.name = "DgraphError";
  }
}

export function configError(message: string): DgraphError {
  return new DgraphError("config", message);
}

/** A request refused before anything is sent. */
export function notSent(sentence: string): DgraphError {
  return new DgraphError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an answer Dgraph does not write. */
export function notDgraph(facts: Facts = {}): DgraphError {
  return new DgraphError("connection", "The answer is not one of Dgraph. Check Host, Port and Path prefix.", facts);
}

/** The failure for an answer whose end never came. */
export function brokeOff(): DgraphError {
  return new DgraphError(
    "connection",
    "The connection ended before the answer did, so the rows behind the ones shown are missing. Run the query again.",
    { isCutShort: true },
  );
}

/** The failure of a request to a session that is closed, which no later one can escape. */
export const sessionClosed = (): DgraphError =>
  new DgraphError("connection", "The connection was closed before the request was sent.");

/** A text of the server's as a sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** A time as a sentence says it. */
export function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** What `asked` answers, or undefined where this user may not read it or is not let through to it. */
export async function permitted<Answered>(asked: Promise<Answered>): Promise<Answered | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!(error instanceof DgraphError) || (error.kind !== "permission" && error.facts.isWithheld !== true))
      throw error;
    return undefined;
  }
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof DgraphError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(error.facts.position === undefined ? {} : { position: error.facts.position }),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
