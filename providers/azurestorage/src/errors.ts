/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. No sentence repeats a text the user typed or the server sent unless the raising module says how it was
 * checked, since either may hold the key, the SAS or the token.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type AzureErrorKind = Extract<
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

export const CANCELLED = "The request was cancelled.";
export const CLOSED = "The connection was closed before the request was sent.";

/** A failure of this package. */
export class AzureError extends Error {
  constructor(
    readonly kind: AzureErrorKind,
    message: string,
    /** The HTTP status of the answer it stands for, and the service's own word for what is wrong. */
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "AzureError";
  }
}

export function configError(message: string): AzureError {
  return new AzureError("config", message);
}

/** A field a connection is refused for before anything is dialled, which the sentence ends by saying. */
export function refusedField(sentence: string): AzureError {
  return configError(`${sentence} Nothing was sent.`);
}

/** A request refused before anything is sent, which its words end by saying. */
export function refusedBeforeSend(sentence: string): AzureError {
  return new AzureError("refused-before-send", `${sentence} Nothing was sent.`);
}

/** The failure for an answer that is none of the service that was asked. */
export function notAzure(service: "blob" | "queue" | "table"): AzureError {
  return new AzureError(
    "connection",
    `The server's answer is not one of Azure's ${service} service. Check Host and Port.`,
  );
}

/** Whether a service answered and turned the request away, so that the other services may still answer. */
export function isRefusal(error: unknown): error is AzureError {
  return error instanceof AzureError && error.status !== undefined && error.status >= 400;
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof AzureError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
