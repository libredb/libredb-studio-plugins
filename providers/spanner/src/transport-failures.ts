/**
 * The failures of the one HTTP transport of the package, the sign-in's: the SDK's text transport builds every refusal
 * and every failure through this factory, so each is born as this package's. A message never carries a header, a form
 * or a body.
 */
import type { TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError, SpannerError } from "./errors";

const WHERE = "Google's sign-in address could not be asked for a token.";

/** A token request that did not complete. */
export class SpannerTransportFailure extends SpannerError {
  constructor(failureKind: TransportFailureKind, message: string) {
    const kind = failureKind === "aborted" ? "cancelled" : failureKind === "timeout" ? "timeout" : "connection";
    super(kind, `${WHERE} ${message}`);
    this.name = "SpannerTransportFailure";
  }
}

export const SPANNER_FAILURES: TransportFailures = Object.freeze({
  refusal: (message: string) => configError(message),
  failure: (kind: TransportFailureKind, message: string) => new SpannerTransportFailure(kind, message),
  unreachable: (endpoint: string, waitedMs: number) =>
    new SpannerTransportFailure(
      "unreachable",
      `No answer from ${endpoint} after ${Math.round(waitedMs / 100) / 10} s.`,
    ),
});
