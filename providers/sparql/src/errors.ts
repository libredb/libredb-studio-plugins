/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the password or personal data.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SparqlErrorKind = Extract<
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

export interface ErrorFacts {
  /** Set where a stop ended the request before anything of it left this process. */
  readonly neverSent?: true;
  /** Set where the connection ended before the end of the answer. */
  readonly brokeOff?: true;
}

/** A failure of this package. */
export class SparqlError extends Error {
  constructor(
    readonly kind: SparqlErrorKind,
    message: string,
    readonly facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "SparqlError";
  }
}

export function configError(message: string): SparqlError {
  return new SparqlError("config", message);
}

/** A text or a path refused before anything is sent, which `reason` is told to have said. */
export function refusedBeforeSend(reason: string): SparqlError {
  return new SparqlError("refused-before-send", `${reason} Nothing was sent.`);
}

/** The failure for an answer that is none of the protocol. */
export function notSparql(): SparqlError {
  return new SparqlError(
    "connection",
    "The address does not answer in the SPARQL protocol. Check Host, Port and Query path.",
  );
}

/** The failure for an answer that ends before its end, with the server's own `words` where it wrote any. */
export function brokeOff(words?: string): SparqlError {
  return new SparqlError(
    "database",
    words === undefined
      ? "The server broke off its answer before its end. Narrow the query, or give it more time."
      : `The server broke off its answer: ${words}`,
    { brokeOff: true },
  );
}

/** A seconds count as a sentence says it. */
export function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SparqlError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
