/**
 * The package's failures, each carrying the contract kind Studio answers it as. No sentence repeats a text the server
 * sent unless refusals.ts cleaned it: an error of Salesforce's repeats the statement, with the names in it.
 */
import { ENGINE_CODE_PATTERN, type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SalesforceErrorKind = Extract<
  ProviderErrorKind,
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

/** What a failure says beside its kind and its sentence. */
export interface FailureFacts {
  /** Salesforce's own name of the refusal: capital letters and underscores alone. */
  readonly code?: string;
  /** Where the fault is in the statement, counted from 1 in UTF-16 code units. */
  readonly position?: number;
}

/** A failure of this package. */
export class SalesforceError extends Error {
  constructor(
    readonly kind: SalesforceErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "SalesforceError";
  }
}

export function configError(message: string): SalesforceError {
  return new SalesforceError("config", message);
}

/** A statement or a name refused before anything is sent. */
export function refusedBeforeSend(sentence: string, position?: number): SalesforceError {
  return new SalesforceError("refused-before-send", sentence, position === undefined ? {} : { position });
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, and anything else as itself: a
 * refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SalesforceError)) return error;
  const { position, code } = error.facts;
  return providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(position === undefined ? {} : { position }),
    ...(code !== undefined && ENGINE_CODE_PATTERN.test(code) ? { engineCode: code } : {}),
  });
}
