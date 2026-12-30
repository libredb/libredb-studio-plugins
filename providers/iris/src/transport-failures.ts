/**
 * The failure factory the transports are built with: the SDK builds every refusal and every failure through it, so
 * each is born as this package's class. A failure keeps the SDK's kind, which the client words (client.ts).
 */
import type { TransportFailureDetail, TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError } from "./errors";

/** A request that did not complete. The SDK's sentence holds no header, no query and no body. */
export class TransportFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
    /** The runtime's word for what was wrong with a connection that was open. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "TransportFailure";
  }
}

function codeOf({ cause, truncated }: TransportFailureDetail): string | undefined {
  // An answer that began is told apart by its own sentence.
  if (truncated === true || !(cause instanceof Error) || !("code" in cause)) return undefined;
  return typeof cause.code === "string" ? cause.code : undefined;
}

export const TRANSPORT_FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string, detail: TransportFailureDetail = {}) =>
    new TransportFailure(kind, message, codeOf(detail)),
  unreachable: (endpoint: string) => new TransportFailure("unreachable", `No answer from ${endpoint}`),
});
