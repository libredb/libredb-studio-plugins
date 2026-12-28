/**
 * The failure factory the transports are built with: the SDK builds every refusal and every failure through it, so
 * each is born as this package's class. A failure keeps the SDK's kind, which the client words (client.ts).
 */
import type { TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError } from "./errors";

/** A request that did not complete. The SDK's sentence holds no header, no query and no body. */
export class TransportFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "TransportFailure";
  }
}

export const TRANSPORT_FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string) => new TransportFailure(kind, message),
  unreachable: (endpoint: string) => new TransportFailure("unreachable", `No answer from ${endpoint}`),
});
