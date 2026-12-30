/**
 * The package's failures, each carrying the contract kind Studio answers it as. Every sentence is one of the package's
 * own: none takes in a text of the user's, of Google's or of the spreadsheet's, since each may hold a credential, an
 * address or the content of a cell.
 */
import { ENGINE_CODE_PATTERN, type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type SheetsErrorKind = Extract<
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

/** What a failure says beside its kind and its sentence. */
export interface FailureFacts {
  /** Google's own name of the refusal, one word in capitals. */
  readonly code?: string;
  /** Google knew no place of the request in this spreadsheet, which one renamed or deleted meanwhile explains. */
  readonly stale?: boolean;
  /** The answer was larger than one may be, so fewer rows may fit. */
  readonly tooLarge?: boolean;
  /** Google refused the token itself. */
  readonly tokenRefused?: boolean;
}

/** A failure of this package. */
export class SheetsError extends Error {
  constructor(
    readonly kind: SheetsErrorKind,
    message: string,
    readonly facts: FailureFacts = {},
  ) {
    super(message);
    this.name = "SheetsError";
  }
}

export const configError = (message: string): SheetsError => new SheetsError("config", message);

/** A request or a path refused before anything is sent. */
export const refusedBeforeSend = (sentence: string): SheetsError =>
  new SheetsError("refused-before-send", `${sentence} Nothing was sent.`);

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof SheetsError)) return error;
  const { code } = error.facts;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
    ...(code !== undefined && ENGINE_CODE_PATTERN.test(code) ? { engineCode: code } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
