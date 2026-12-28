/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the one conversion to the value
 * the record throws.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type GnmiErrorKind = Extract<
  ProviderErrorKind,
  "config" | "connection" | "authentication" | "query" | "refused-before-send" | "timeout" | "cancelled"
>;

/** A failure in the package's own words. */
export class GnmiFailure extends Error {
  constructor(
    readonly kind: GnmiErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GnmiFailure";
  }
}

/** A connection the package refuses before it opens a channel. */
export function configError(message: string): GnmiFailure {
  return new GnmiFailure("config", message);
}

/** A field of the wrong type, named with what it must be and never with its value. */
export function wrongType(field: string, expected: string): GnmiFailure {
  return configError(`The connection's ${field} must be ${expected}.`);
}

/** A read request refused before anything is sent, with the code of the rule it broke. */
export class RequestRefusal extends GnmiFailure {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super("refused-before-send", message);
    this.name = "RequestRefusal";
  }
}

/**
 * A failure as the record throws it: a package failure as the SDK's `providerError` of its kind and words, with the
 * outcome not-sent where nothing was sent; anything else as itself, a refusal of the host's egress service among them.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof GnmiFailure)) return error;
  return providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
}
